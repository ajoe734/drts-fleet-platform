// Generic, offline-verifiable composition control for COMPOSE's cross-module
// resource acquisition (API-DB, Asterisk/PBX channel+bridge+ExternalMedia,
// provider session, ...). This module never starts a service, Docker, SIP or
// a browser, and it never defines a second case registry, smoke selection or
// entry point: it is a library `run.mjs` imports, not a runner. See README.md
// for the staged-deadline/cleanup contract and how the original card's single
// `run.mjs` is expected to wire real stage acquire/release functions (reusing
// `asterisk/readiness.mjs`'s judgeReadiness, `compose/smoke-plan.mjs`'s
// loadSmokePlan, and api-db's withVoiceAudioDatabase-style per-resource
// try/finally) through it.
//
// Every run holds its acquired resources only in a local closure (the
// `acquiredStack` built inside `runLifecycle`'s own call). There is no
// module-level mutable state, so two concurrent `runLifecycle` calls can
// never observe or release each other's resources: isolation is structural,
// not a check this module has to perform.

import { deserialize, serialize } from "node:v8";

export const STAGE_STATUSES = Object.freeze([
  "acquired",
  "skipped",
  "failed",
  "timed_out",
  "cancelled",
]);

export const RUN_STATUSES = Object.freeze(["ready", "failed", "cancelled"]);

export const CLEANUP_STATUSES = Object.freeze(["released", "release_failed"]);

export const LATE_ARRIVAL_STATUSES = Object.freeze([
  "late_released",
  "late_release_failed",
  "late_failed",
]);

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// ---------------------------------------------------------------------------
// Cancellation token. `cancel()` is idempotent: the second call is a no-op,
// so a caller that cancels twice (or cancels after the run already finished)
// never re-notifies listeners or re-triggers cleanup.
// ---------------------------------------------------------------------------

export function createLifecycleCancellation() {
  let cancelled = false;
  let reason = null;
  const listeners = new Set();
  return {
    get cancelled() {
      return cancelled;
    },
    get reason() {
      return reason;
    },
    cancel(why = "cancelled") {
      if (cancelled) return;
      cancelled = true;
      reason = why;
      const toNotify = [...listeners];
      listeners.clear();
      for (const listener of toNotify) listener(why);
    },
    onCancel(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("onCancel requires a listener function");
      }
      if (cancelled) {
        listener(reason);
        return () => {};
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// ---------------------------------------------------------------------------
// Manual scheduler. `now()` only moves when a test calls `advance(ms)`; timers
// fire in (dueMs, registration order), never by reading the wall clock or by
// sleeping. This is the "controlled clock" the offline tests drive; a real
// `run.mjs` supplies any scheduler implementing the same now/setTimer/
// clearTimer contract (e.g. a thin wrapper over real timers) — this module
// never assumes which one it is given.
// ---------------------------------------------------------------------------

export function createManualScheduler(startMs = 0) {
  if (!Number.isSafeInteger(startMs) || startMs < 0) {
    throw new TypeError(
      "createManualScheduler requires a non-negative integer startMs",
    );
  }
  let now = startMs;
  let nextId = 1;
  let registrationOrder = 0;
  const timers = new Map();

  function fireDue() {
    for (;;) {
      let dueId = null;
      let due = null;
      for (const [id, timer] of timers) {
        if (timer.dueMs > now) continue;
        if (
          due === null ||
          timer.dueMs < due.dueMs ||
          (timer.dueMs === due.dueMs && timer.order < due.order)
        ) {
          dueId = id;
          due = timer;
        }
      }
      if (due === null) return;
      timers.delete(dueId);
      due.callback();
    }
  }

  return {
    now: () => now,
    setTimer(delayMs, callback) {
      if (!Number.isSafeInteger(delayMs) || delayMs < 0) {
        throw new TypeError("setTimer requires a non-negative integer delayMs");
      }
      if (typeof callback !== "function") {
        throw new TypeError("setTimer requires a callback function");
      }
      const id = nextId;
      nextId += 1;
      timers.set(id, {
        dueMs: now + delayMs,
        callback,
        order: registrationOrder,
      });
      registrationOrder += 1;
      fireDue();
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      if (
        !Number.isSafeInteger(ms) ||
        ms < 0 ||
        !Number.isSafeInteger(now + ms)
      ) {
        throw new TypeError("advance requires a non-negative integer ms");
      }
      now += ms;
      fireDue();
      return now;
    },
  };
}

function validateScheduler(scheduler) {
  if (
    !scheduler ||
    typeof scheduler.now !== "function" ||
    typeof scheduler.setTimer !== "function" ||
    typeof scheduler.clearTimer !== "function"
  ) {
    throw new TypeError(
      "runLifecycle requires a scheduler with now/setTimer/clearTimer",
    );
  }
}

function validateStages(stages) {
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new TypeError("runLifecycle requires a non-empty stages array");
  }
  const ids = new Set();
  for (const stage of stages) {
    if (!stage || !nonEmptyString(stage.id)) {
      throw new TypeError("each stage requires a non-empty string id");
    }
    if (ids.has(stage.id)) {
      throw new TypeError(`duplicate_stage_id:${stage.id}`);
    }
    ids.add(stage.id);
    if (
      typeof stage.acquire !== "function" ||
      typeof stage.release !== "function"
    ) {
      throw new TypeError(
        `stage ${stage.id} requires acquire and release functions`,
      );
    }
    if (!positiveInt(stage.timeoutMs)) {
      throw new TypeError(
        `stage ${stage.id} requires a positive integer timeoutMs`,
      );
    }
  }
}

// Reverse-acquisition-order cleanup. One resource's release failing never
// stops the rest: losing a second resource to a leak because the first
// refused to release would be strictly worse than reporting both failures.
async function cleanupStack(stack) {
  const reports = [];
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const entry = stack[index];
    try {
      await entry.release(entry.resource, { lateArrival: false });
      reports.push({ id: entry.id, status: "released" });
    } catch (error) {
      reports.push({ id: entry.id, status: "release_failed", error });
    }
  }
  return reports;
}

// `dispose()` is the normal-teardown path for a `ready` run. Caching the
// first call's promise makes repeated dispose() calls idempotent: later
// callers observe the same settled report instead of releasing twice.
function createDisposer(stack) {
  let disposePromise = null;
  return function dispose() {
    if (!disposePromise) disposePromise = cleanupStack(stack);
    return disposePromise;
  };
}

// Races one stage's acquire against its own deadline and against external
// cancellation. Both promises below are built synchronously so their timer
// and listener registrations exist before this function returns.
//
// The acquire call is never abandoned when it loses the race: `lateHandled`
// always awaits its eventual settlement (however late) and releases it if it
// turns out to have produced a resource, so a stage that times out or is
// cancelled while in flight can never leak what it was building.
function raceStage(stage, cancellation, scheduler, deadlineMs) {
  const startMs = scheduler.now();
  let timerToken;
  let unsubscribeCancel = () => {};

  const acquireRace = Promise.resolve()
    .then(() =>
      stage.acquire({
        cancelled: () => cancellation.cancelled,
        now: () => scheduler.now(),
      }),
    )
    .then(
      (resource) => ({
        via: "acquired",
        resource,
        settledAtMs: scheduler.now(),
      }),
      (error) => ({ via: "failed", error }),
    );

  const timeoutPromise = new Promise((resolve) => {
    timerToken = scheduler.setTimer(deadlineMs - startMs, () =>
      resolve({ via: "timeout" }),
    );
  });

  const cancelPromise = new Promise((resolve) => {
    if (cancellation.cancelled) {
      resolve({ via: "cancelled", reason: cancellation.reason });
      return;
    }
    unsubscribeCancel = cancellation.onCancel((reason) =>
      resolve({ via: "cancelled", reason }),
    );
  });

  const winnerPromise = Promise.race([
    acquireRace,
    timeoutPromise,
    cancelPromise,
  ]).then((winner) => {
    scheduler.clearTimer(timerToken);
    unsubscribeCancel();
    // A due timer can still be queued when acquire fulfills. Classify once
    // for both consumers so only lateHandled owns an expired resource.
    if (winner.via === "acquired" && winner.settledAtMs >= deadlineMs) {
      return { via: "timeout" };
    }
    return winner;
  });

  const lateHandled = winnerPromise.then(async (winner) => {
    if (winner.via === "acquired" || winner.via === "failed") return null;
    const late = await acquireRace;
    if (late.via === "failed") {
      return {
        id: stage.id,
        status: "late_failed",
        error: late.error ?? null,
        settledAtMs: scheduler.now(),
      };
    }
    try {
      await stage.release(late.resource, { lateArrival: true });
      return {
        id: stage.id,
        status: "late_released",
        settledAtMs: scheduler.now(),
      };
    } catch (error) {
      return {
        id: stage.id,
        status: "late_release_failed",
        error,
        settledAtMs: scheduler.now(),
      };
    }
  });

  const outcomePromise = winnerPromise.then((winner) => {
    if (winner.via === "acquired") {
      return { status: "acquired", resource: winner.resource };
    }
    if (winner.via === "failed") {
      return {
        status: "failed",
        reason: "acquire_rejected",
        error: winner.error,
      };
    }
    if (winner.via === "timeout") {
      return { status: "timed_out", reason: "stage_deadline_elapsed" };
    }
    return { status: "cancelled", reason: winner.reason ?? "cancelled" };
  });

  return { outcomePromise, lateHandled };
}

function observerSnapshot(report) {
  const { reason } = report;
  if (typeof reason !== "object" && typeof reason !== "function") {
    return { ...report };
  }

  // cancel(why) can supply mutable data shared with firstFailure. Serialize
  // by value because structuredClone can leave shared memory writable.
  try {
    return { ...report, reason: deserialize(serialize(reason)) };
  } catch {
    // Still notify once for an opaque cause. Keep the original on the result.
    return { ...report, reason: "cancelled" };
  }
}

// The single entry point this module hands to `run.mjs`. Acquires `stages`
// in order under a bounded per-stage deadline (`stage.timeoutMs`) and a
// bounded overall deadline (`overallTimeoutMs`); on the first failure,
// timeout or cancellation it stops starting new stages and releases what it
// already acquired, in reverse order. The first failure recorded is the one
// reported — a later cleanup failure or a late-arriving resource's own
// failure is recorded separately and never replaces it.
//
// `onStageSettled(report)` is an optional observability hook invoked (and
// awaited, if it returns a promise) right after each stage's report is
// recorded and before the next stage's preconditions are checked. The hook
// receives a private snapshot. Its failure stops acquisition without changing
// the stage's own outcome. `run.mjs` can use it for progress evidence or to
// act between stages (e.g. advance a test scheduler).
export async function runLifecycle({
  runId,
  stages,
  scheduler,
  overallTimeoutMs,
  cancellation = createLifecycleCancellation(),
  onStageSettled,
}) {
  if (onStageSettled !== undefined && typeof onStageSettled !== "function") {
    throw new TypeError("onStageSettled must be a function when provided");
  }
  if (!nonEmptyString(runId)) {
    throw new TypeError("runLifecycle requires a non-empty string runId");
  }
  validateScheduler(scheduler);
  validateStages(stages);
  if (!positiveInt(overallTimeoutMs)) {
    throw new TypeError(
      "runLifecycle requires a positive integer overallTimeoutMs",
    );
  }

  const startedAtMs = scheduler.now();
  const overallDeadlineMs = startedAtMs + overallTimeoutMs;
  if (!Number.isSafeInteger(overallDeadlineMs)) {
    throw new TypeError("overallTimeoutMs overflows the scheduler clock");
  }

  const acquiredStack = [];
  const stageReports = [];
  const lateHandledPromises = [];
  let firstFailure = null;

  function recordFailure(stageId, reason, error = null) {
    if (firstFailure) return;
    firstFailure = { stageId, reason, error };
  }

  async function settle(report, stageError) {
    const { id, status, reason } = report;
    stageReports.push(report);
    // The stage settled first, even if reporting it also fails.
    if (status !== "acquired") recordFailure(id, reason, stageError);
    if (!onStageSettled) return;
    try {
      await onStageSettled(observerSnapshot(report));
    } catch (error) {
      recordFailure(id, "on_stage_settled_failed", error);
    }
  }

  for (const stage of stages) {
    if (cancellation.cancelled) {
      await settle({ id: stage.id, status: "skipped", reason: "cancelled" });
      continue;
    }
    if (firstFailure) {
      await settle({
        id: stage.id,
        status: "skipped",
        reason: "previous_stage_failed",
      });
      continue;
    }

    const now = scheduler.now();
    const stageDeadlineMs = Math.min(now + stage.timeoutMs, overallDeadlineMs);
    if (stageDeadlineMs <= now) {
      await settle({
        id: stage.id,
        status: "skipped",
        reason: "overall_deadline_elapsed",
      });
      continue;
    }

    const { outcomePromise, lateHandled } = raceStage(
      stage,
      cancellation,
      scheduler,
      stageDeadlineMs,
    );
    lateHandledPromises.push(lateHandled);
    const outcome = await outcomePromise;

    if (outcome.status === "acquired") {
      acquiredStack.push({
        id: stage.id,
        resource: outcome.resource,
        release: stage.release,
      });
      await settle({ id: stage.id, status: "acquired" });
    } else {
      await settle(
        { id: stage.id, status: outcome.status, reason: outcome.reason },
        outcome.error,
      );
    }
  }

  // No next stage checks cancellation or the budget after the final observer.
  // Use the same instant for the deadline check and the ready handoff.
  if (!firstFailure) {
    const lastStageId = acquiredStack.at(-1).id;
    const settledAtMs = scheduler.now();
    if (cancellation.cancelled) {
      recordFailure(lastStageId, cancellation.reason ?? "cancelled");
    } else if (settledAtMs >= overallDeadlineMs) {
      recordFailure(lastStageId, "overall_deadline_elapsed");
    } else {
      return {
        runId,
        status: "ready",
        startedAtMs,
        settledAtMs,
        stages: stageReports,
        firstFailure: null,
        cleanup: [],
        lateArrivals: [],
        resources: new Map(
          acquiredStack.map((entry) => [entry.id, entry.resource]),
        ),
        dispose: createDisposer(acquiredStack),
      };
    }
  }

  const [cleanupReports, lateSettled] = await Promise.all([
    cleanupStack(acquiredStack),
    Promise.all(lateHandledPromises),
  ]);
  return {
    runId,
    status: cancellation.cancelled ? "cancelled" : "failed",
    startedAtMs,
    settledAtMs: scheduler.now(),
    stages: stageReports,
    firstFailure,
    cleanup: cleanupReports,
    lateArrivals: lateSettled.filter((entry) => entry !== null),
    resources: null,
    dispose: null,
  };
}
