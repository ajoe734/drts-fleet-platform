// VOICE-E2E-COMPOSE-001-DEV-22 under VOICE-E2E-COMPOSE-001. Joins the merged
// parts behind the single `../run.mjs` entry point: smoke selection, request
// preflight, pinned stages, the call itself, cleanup and one result.
//
// This module starts nothing by itself. Every resource and the call come from
// the functions passed in. Ordinary LIVE requests are always refused. Only
// the protected controller can hand off a reserved, single-use invocation.

import { performance } from "node:perf_hooks";
import { preflightHostedPlan } from "../ci/hosted-plan.mjs";
import {
  commitSha,
  DETERMINISTIC,
  LIVE,
  manifestSha256,
  oneOf,
  positive,
  scopeShape,
  shape,
  slug,
} from "../evidence/format.mjs";
import { createLifecycleCancellation, runLifecycle } from "./lifecycle.mjs";
import {
  createPinnedResourceStage,
  dueFieldsByStage,
} from "./resource-pins.mjs";
import { FIELD_STAGES } from "./resource-readback.mjs";
import { loadSmokePlan } from "./smoke-plan.mjs";

// Acquisition order. Release runs in reverse.
export const REQUIRED_STAGE_IDS = Object.freeze([
  "api_db",
  "asterisk",
  "worker",
  "provider",
]);

// Fails on import if the table leaves out a field.
const DUE_FIELDS = dueFieldsByStage(REQUIRED_STAGE_IDS, FIELD_STAGES);

export const STEP_STATUSES = Object.freeze([
  "passed",
  "failed",
  "blocked",
  "not_run",
]);

export const EXIT_CODES = Object.freeze({
  passed: 0,
  failed: 1,
  blocked: 2,
  not_run: 3,
});

// setTimeout silently turns anything longer into 1 ms.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const EXPIRED = Object.freeze({ via: "expired" });

const timeoutsShape = shape({
  acquireMs: positive,
  callMs: positive,
  drainMs: positive,
  releaseMs: positive,
});
// Strict, so a call cannot attach its own pass count or authorization.
const callResultShape = shape(
  { status: oneOf(...STEP_STATUSES) },
  { reason: slug },
);

function validOr(fallback, validator, value) {
  try {
    validator(value, "value");
    return value;
  } catch {
    return fallback;
  }
}

/**
 * Real timers on the monotonic clock, in the now/setTimer/clearTimer contract
 * `runLifecycle` requires. `now()` is whole milliseconds. Node may deliver a
 * timer just before that clock reaches the due time, so each delivery checks
 * the clock and waits for the remainder.
 */
export function createMonotonicScheduler() {
  const now = () => Math.floor(performance.now());
  return {
    now,
    setTimer(delayMs, callback) {
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
        throw new TypeError("setTimer requires a non-negative integer delayMs");
      }
      if (typeof callback !== "function") {
        throw new TypeError("setTimer requires a callback function");
      }
      const dueMs = now() + delayMs;
      const token = {};
      const wait = (ms) => {
        token.timer = setTimeout(
          () => {
            const remainingMs = dueMs - now();
            if (remainingMs > 0) wait(remainingMs);
            else callback();
          },
          Math.min(ms, MAX_TIMEOUT_MS),
        );
      };
      wait(delayMs);
      return token;
    },
    clearTimer(token) {
      clearTimeout(token?.timer);
    },
  };
}

// Stops waiting after `ms`. The work itself keeps running, so callers must
// report EXPIRED rather than treat the work as finished.
async function within(work, ms, scheduler) {
  let timer;
  const expiry = new Promise((resolve) => {
    timer = scheduler.setTimer(ms, () => resolve(EXPIRED));
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    scheduler.clearTimer(timer);
  }
}

// The reason to refuse this run, or null. Runs before any factory is called.
function refusal({ request, control, approvedScope, timeouts }) {
  if (request?.profile === LIVE) return "live_not_authorized";
  const plan = preflightHostedPlan(request, control);
  if (!plan.ok) return plan.reason;

  if (validOr(null, scopeShape, approvedScope) === null) return "invalid_scope";
  // The scope is what the stages really pin. It cannot carry a live run in
  // under an offline profile.
  if (
    approvedScope.evidenceClass !== DETERMINISTIC ||
    approvedScope.provider !== "deterministic"
  ) {
    return "live_not_authorized";
  }
  if (approvedScope.candidateSha !== plan.candidateSha)
    return "candidate_mismatch";
  if (approvedScope.profile !== plan.profile) return "scope_profile_mismatch";

  if (validOr(null, timeoutsShape, timeouts) === null)
    return "invalid_timeouts";
  return null;
}

/**
 * One run: select and check, acquire each stage, call each smoke step, release
 * in `finally`, return the result. Never rejects for a failed run. The inputs
 * and the factory, call and release contracts are in README.md.
 */
export async function runHarness(options) {
  const {
    runId,
    request,
    control,
    approvedScope,
    stageFactories,
    driveCall,
    timeouts,
    scheduler = createMonotonicScheduler(),
    cancellation = createLifecycleCancellation(),
  } = options;
  const smokePlan = loadSmokePlan();
  const smokePlanSha256 = manifestSha256(smokePlan);
  // Admission is keyed by object identity, consumed before any factory, and
  // cannot be serialized into the request, scope or public preflight file.
  const selection =
    request?.profile === LIVE && options.admission
      ? (await import("./d2-execution.mjs")).consumeD2Admission(options)
      : null;
  const schedule = selection
    ? [
        smokePlan[0],
        ...selection.map((id) => Object.freeze({ id, caseId: id })),
      ]
    : smokePlan;
  const steps = schedule.map(({ id }) => ({
    id,
    status: "not_run",
    reason: null,
  }));
  // Unvalidated input is never echoed into the result.
  const candidateSha = validOr(null, commitSha, request?.candidateSha);
  const profile = validOr(null, slug, request?.profile);

  let firstFailure = null;
  let stages = [];
  let cleanup = [];
  let lateArrivals = [];
  let unsettledStepId = null;

  // Only cancel(why) can supply a reason that is not already a fixed code.
  const label = (reason) => validOr("cancelled", slug, reason);

  function fail(phase, reason, detail = {}) {
    const { stageId = null, stepId = null, error = null } = detail;
    firstFailure ??= { phase, stageId, stepId, reason: label(reason), error };
  }

  function result() {
    const results = Object.fromEntries(
      STEP_STATUSES.map((status) => [
        status,
        steps
          .filter((step) => step.status === status)
          .map(({ id, reason }) => ({ id, reason })),
      ]),
    );
    let status = firstFailure?.phase === "request" ? "blocked" : "failed";
    if (!firstFailure) {
      status =
        ["blocked", "not_run"].find((name) => results[name].length > 0) ??
        "passed";
    }
    return {
      runId,
      status,
      candidateSha,
      profile,
      smokePlanSha256,
      // Constants. Nothing injected into this function can raise them.
      liveAuthorized: false,
      livePasses: 0,
      firstFailure,
      results,
      stages,
      cleanup,
      lateArrivals,
      unsettledStepId,
    };
  }

  function refuse(reason, detail) {
    fail("request", reason, detail);
    for (const step of steps)
      Object.assign(step, { status: "blocked", reason });
    return result();
  }

  const refused =
    !selection && refusal({ request, control, approvedScope, timeouts });
  if (refused) return refuse(refused);

  const factories = stageFactories ?? {};
  for (const stageId of REQUIRED_STAGE_IDS) {
    if (typeof factories[stageId] !== "function")
      return refuse("missing_stage", { stageId });
  }
  for (const stageId of Object.keys(factories)) {
    if (!REQUIRED_STAGE_IDS.includes(stageId))
      return refuse("unexpected_stage", { stageId });
  }
  if (typeof driveCall !== "function") return refuse("missing_call_driver");

  const held = new Map();
  let started = false;

  function buildStage(stageId) {
    const spec = factories[stageId]({
      runId,
      candidateSha,
      profile,
      approvedScope: structuredClone(
        selection ? options.admission.pins : approvedScope,
      ),
    });
    const { timeoutMs, acquireResource, observeResources, releaseResource } =
      spec;
    positive(timeoutMs, "timeoutMs");
    const boundedRelease = async (resource, info) => {
      const released = (async () => releaseResource(resource, info))();
      const outcome = await within(released, timeouts.releaseMs, scheduler);
      if (outcome === EXPIRED) {
        throw Object.assign(new Error("release_deadline_elapsed"), {
          code: "release_deadline_elapsed",
        });
      }
    };
    const pinned = createPinnedResourceStage({
      id: stageId,
      timeoutMs,
      approvedScope,
      // Set here only. A factory has no say in what its stage compares.
      dueFields: DUE_FIELDS[stageId],
      acquireResource,
      observeResources,
      // Anything else is left for createPinnedResourceStage to reject.
      releaseResource:
        typeof releaseResource === "function"
          ? boundedRelease
          : releaseResource,
    });
    return {
      ...pinned,
      async acquire(ctx) {
        started = true;
        const resource = await pinned.acquire({
          ...ctx,
          resources: new Map(held),
        });
        held.set(stageId, resource);
        return resource;
      },
    };
  }

  const pinnedStages = [];
  for (const stageId of REQUIRED_STAGE_IDS) {
    try {
      pinnedStages.push(buildStage(stageId));
    } catch (error) {
      return refuse("invalid_stage", { stageId, error });
    }
  }

  let lifecycle;
  try {
    lifecycle = await runLifecycle({
      runId,
      stages: pinnedStages,
      scheduler,
      overallTimeoutMs: timeouts.acquireMs,
      cancellation,
    });
  } catch (error) {
    // runLifecycle rejects its own arguments before it acquires anything.
    if (!started) return refuse("invalid_configuration", { error });
    fail("acquire", "lifecycle_rejected", { error });
    return result();
  }

  stages = lifecycle.stages.map((stage) =>
    stage.reason === undefined
      ? stage
      : { ...stage, reason: label(stage.reason) },
  );
  lateArrivals = lifecycle.lateArrivals;
  if (lifecycle.status !== "ready") {
    const { stageId, reason, error } = lifecycle.firstFailure;
    fail("acquire", reason, { stageId, error });
    cleanup = lifecycle.cleanup;
    return result();
  }

  async function call(step, stepId, limitMs = timeouts.callMs, race) {
    const controller = new AbortController();
    const deadlineMs = scheduler.now() + limitMs;
    const work = (async () =>
      driveCall({
        runId,
        candidateSha,
        profile,
        ...(step ? { step } : { scenarioId: stepId, race }),
        resources: lifecycle.resources,
        signal: controller.signal,
        now: () => scheduler.now(),
      }))().then(
      // A due timer can still be queued when the call returns.
      (value) =>
        scheduler.now() < deadlineMs ? { via: "returned", value } : EXPIRED,
      (error) => ({ via: "rejected", error }),
    );
    let unsubscribe;
    const cancelled = new Promise((resolve) => {
      unsubscribe = cancellation.onCancel((reason) =>
        resolve({ via: "cancelled", reason: label(reason) }),
      );
    });

    let outcome;
    try {
      outcome = await within(
        Promise.race([work, cancelled]),
        limitMs,
        scheduler,
      );
    } finally {
      unsubscribe();
    }
    if (outcome.via === "rejected") {
      return {
        status: "failed",
        reason: "call_rejected",
        error: outcome.error,
      };
    }
    if (outcome.via === "returned") {
      try {
        callResultShape(outcome.value, "call");
      } catch (error) {
        return { status: "failed", reason: "invalid_call_result", error };
      }
      const { status, reason } = outcome.value;
      return {
        status,
        reason: reason ?? (status === "failed" ? "call_failed" : null),
      };
    }

    // Let the call hang up before its resources go away, but not forever.
    controller.abort();
    const settled = await within(
      work.then(() => null),
      timeouts.drainMs,
      scheduler,
    );
    if (settled === EXPIRED) unsettledStepId = stepId;
    return {
      status: "failed",
      reason: outcome.reason ?? "call_deadline_elapsed",
    };
  }

  // A pause between two calls. Cancelling the run ends it early.
  async function pause(ms) {
    let unsubscribe;
    const cancelled = new Promise((resolve) => {
      unsubscribe = cancellation.onCancel(resolve);
    });
    try {
      await within(cancelled, ms, scheduler);
    } finally {
      unsubscribe();
    }
  }

  try {
    const callBudgetEnd = scheduler.now() + steps.length * timeouts.callMs;
    for (const [index, row] of steps.entries()) {
      if (cancellation.cancelled)
        fail("call", cancellation.reason, { stepId: row.id });
      if (firstFailure) break;
      const { status, reason, error } = await call(
        schedule[index],
        row.id,
      ).catch((rejected) => ({
        status: "failed",
        reason: "call_rejected",
        error: rejected,
      }));
      Object.assign(row, { status, reason });
      if (status === "failed" || (selection && status !== "passed"))
        fail("call", reason ?? "incomplete_call", { stepId: row.id, error });
    }
    // Supplement the ten unchanged verdicts only on the pinned, zero-cost
    // media profile. Use the unused part of the existing ten-call budget.
    if (
      !firstFailure &&
      profile === "media_only_deterministic" &&
      approvedScope.costCeilingUsdMicros === 0 &&
      typeof lifecycle.resources.get("provider")?.triggerScenario ===
        "function" &&
      steps.slice(0, 3).every((row) => row.status === "passed") &&
      steps
        .slice(3)
        .every(
          (row) =>
            row.status === "blocked" && row.reason === "live_not_authorized",
        )
    ) {
      const { triggerRows } = await import("../scenario/audio-triggers.mjs");
      const { diagnostics } = await import("./callback-race.mjs");
      const provider = lifecycle.resources.get("provider");
      for (const { id, race } of diagnostics(triggerRows())) {
        // The API refuses a busy route for minutes. Wait until the next call
        // has room there, inside the same budget.
        const wait = Math.min(
          provider.triggerDelay?.(id) ?? 0,
          callBudgetEnd - scheduler.now(),
        );
        if (wait > 0) await pause(wait);
        const left = callBudgetEnd - scheduler.now();
        if (cancellation.cancelled || left <= 0) {
          fail(
            "call",
            cancellation.cancelled
              ? cancellation.reason
              : "call_deadline_elapsed",
            { stepId: id },
          );
          break;
        }
        const result = await call(
          null,
          id,
          Math.min(left, timeouts.callMs),
          race,
        );
        if (result.status !== "not_run") {
          fail("call", result.reason ?? "invalid_diagnostic_result", {
            stepId: id,
            error: result.error,
          });
          break;
        }
      }
    }
  } catch (error) {
    fail("call", "trigger_setup_failed", { error });
  } finally {
    cleanup = await lifecycle.dispose();
  }
  const leak = cleanup.find(({ status }) => status !== "released");
  if (leak)
    fail("cleanup", "release_failed", { stageId: leak.id, error: leak.error });
  if (cancellation.cancelled) fail("cleanup", cancellation.reason);
  return result();
}

// Errors from a database, PBX or provider can carry credentials and caller
// data in any field, so only fixed labels leave the process.
function describeError(error) {
  if (error === null || error === undefined) return null;
  if (typeof error !== "object") return { name: typeof error };
  const { name, code, reason, releaseStatus } = error;
  return {
    name: validOr("Error", slug, name),
    code: validOr(undefined, slug, code),
    reason: validOr(undefined, slug, reason),
    releaseStatus: validOr(undefined, slug, releaseStatus),
  };
}

const describeEntry = (entry) =>
  Object.hasOwn(entry, "error")
    ? { ...entry, error: describeError(entry.error) }
    : entry;

/** The JSON text run.mjs prints. `result` keeps the original errors. */
export function formatReport(result) {
  const { firstFailure, cleanup, lateArrivals } = result;
  const report = {
    ...result,
    firstFailure: firstFailure && describeEntry(firstFailure),
    cleanup: cleanup.map(describeEntry),
    lateArrivals: lateArrivals.map(describeEntry),
  };
  return `${JSON.stringify(report, null, 2)}\n`;
}
