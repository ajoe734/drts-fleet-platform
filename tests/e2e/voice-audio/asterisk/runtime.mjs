// VOICE-E2E-ASTERISK-001-DEV-2's controlled start/stop entry point for one
// isolated Asterisk process, wired to this round's readiness judgment. This
// module never spawns a real process itself: every actual start/stop, PID,
// and readiness probe comes from a `driver` the caller injects. On the VM
// this module is developed on, that driver is always an offline double from
// runtime.test.mjs — never `node:child_process`, never a real Asterisk, PJSIP,
// ARI, listener or container. See runtime.md for the full contract and the
// reuse boundary with readiness.mjs and sip-ua-spike/verify_capture.py.

import {
  check,
  commitSha,
  hash,
  oneOf,
  positive,
  shape,
} from "../evidence/format.mjs";
import { checkBuild, checkPreStart } from "./readiness.mjs";

// The only environment this module will ever start a process in. Any other
// value (in particular an existing formal/production environment) is a shape
// violation, not a soft rejection — this module never negotiates with a
// caller claiming a non-isolated target.
const ISOLATED_HOSTED = "isolated_hosted";

export const RUNTIME_STATUSES = Object.freeze([
  "starting",
  "ready",
  "failed",
  "cancelled",
  "stopped",
]);

const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_STOP_GRACE_MS = 3000;

function fn(value, path) {
  check(typeof value === "function", path, "expected_function");
}

// This module never judges build evidence itself — checkBuild (reused below)
// is the sole authority, including on a missing or malformed value. Accept
// whatever the caller sent through unexamined; shape, pin and version
// mismatches all become the same reused "fail" judgment, not a second,
// independently-defined rejection path.
function unexamined() {}

const isolationShape = shape({
  environment: oneOf(ISOLATED_HOSTED),
  runNamespaceHash: hash,
  candidateSha: commitSha,
});

const driverShape = shape(
  { spawn: fn, probePreStart: fn },
  { now: fn, sleep: fn, pollIntervalMs: positive, stopGraceMs: positive },
);

const requestShape = shape(
  {
    isolation: isolationShape,
    build: unexamined,
    driver: driverShape,
    readyTimeoutMs: positive,
  },
  { stopTimeoutMs: positive },
);

// One namespace hash is a single-use identity for exactly one controlled
// process, for the lifetime of this module instance (i.e. this test/worker
// process). It is never recycled across rounds and never read back by
// anything outside this file — COMPOSE only ever holds the hash it was given
// for its own round, never another round's.
const registry = new Map();

// Every process handle this module has ever taken ownership of from
// `driver.spawn()`, across every namespace this module instance has ever
// registered. A driver that hands back a handle already in this set (an
// existing, foreign-round or otherwise reused process) is rejected on sight,
// before any listener is attached and before any signal is ever sent to it —
// this is what stops one round from ever terminating a process that belongs
// to a different round just because a buggy or malicious driver returned the
// same handle twice (see runtime.md's "handle authorization" invariant).
const claimedProcesses = new Set();

function defaultNow() {
  return Date.now();
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Records this entry's process exit/error exactly once, for the entry's
// entire lifetime (not just while a particular wait is in flight). Every
// later consumer — a concurrent boundedWait, a stop arriving after natural
// exit, a cancel racing a late failure — reads the same single observation
// instead of each wiring up its own transient listener that can miss an
// event emitted outside its own narrow attachment window.
function attachExitTracking(entry, child) {
  const onExit = (code, signal) => {
    if (entry.exitInfo) return;
    entry.exitInfo = { code: code ?? null, signal: signal ?? null };
    flushExitWaiters(entry);
  };
  const onError = (error) => {
    if (entry.exitInfo) return;
    entry.exitInfo = {
      error: error instanceof Error ? error.message : String(error),
    };
    flushExitWaiters(entry);
  };
  child.once("exit", onExit);
  child.once("error", onError);
  entry.detachExitTracking = () => {
    child.removeListener("exit", onExit);
    child.removeListener("error", onError);
  };
}

function flushExitWaiters(entry) {
  const waiters = entry.exitWaiters;
  entry.exitWaiters = [];
  for (const resolve of waiters) resolve(entry.exitInfo);
}

// Resolves once this entry's process has been observed to exit/error, or
// immediately if that was already observed. Never attaches a new listener to
// the process itself — it only ever reads `entry.exitInfo`, which
// `attachExitTracking` is the sole writer of.
function waitForExit(entry) {
  if (entry.exitInfo) return Promise.resolve(entry.exitInfo);
  return new Promise((resolve) => {
    entry.exitWaiters.push(resolve);
  });
}

// Polls `probe()` until it reports a defined value, the process is observed
// to exit, a cancellation lands, or `deadlineAtMs` passes — whichever first.
// Every per-iteration wait races the probe call itself (never a bare
// unguarded `await probe()`) against the same permanent exit observation and
// a promise-based cancel signal, so a probe that never resolves can still be
// interrupted by a real process exit or a cancellation instead of hanging
// this round's start forever. Uses the driver's own injected clock
// throughout, so its timing matches the rest of this round exactly.
async function pollForObserved(entry, deadlineAtMs, pollIntervalMs, probe) {
  const { now, sleep } = entry;
  const exited = waitForExit(entry).then((exitInfo) => ({
    kind: "exit",
    exitInfo,
  }));
  const cancelled = entry.cancelSignal.then(() => ({ kind: "cancelled" }));

  for (;;) {
    if (entry.cancelRequested) return { outcome: "cancelled" };
    if (entry.exitInfo) return { outcome: "exited", exitInfo: entry.exitInfo };
    if (now() >= deadlineAtMs) return { outcome: "timedOut" };

    const probed = probe()
      .then((value) => ({ kind: "probe", value }))
      .catch((error) => ({ kind: "probeError", error }));
    const result = await Promise.race([probed, exited, cancelled]);

    // Re-check after the race settles: a cancellation or a real exit may
    // have landed in the same tick as a probe value that was already in
    // flight, and neither may ever be reported back as success.
    if (entry.cancelRequested || result.kind === "cancelled") {
      return { outcome: "cancelled" };
    }
    if (result.kind === "exit") {
      return { outcome: "exited", exitInfo: result.exitInfo };
    }
    if (result.kind === "probeError") {
      return { outcome: "probeError", error: result.error };
    }
    if (result.value !== undefined) {
      if (entry.exitInfo) {
        return { outcome: "exited", exitInfo: entry.exitInfo };
      }
      // A probe that only resolves after the deadline has already passed —
      // however legitimate the value it carries — is a timeout, not a late
      // success; the bounded-wait invariant never lets a tardy observation
      // win just because nothing else raced it to the deadline first.
      if (now() > deadlineAtMs) return { outcome: "timedOut" };
      return { outcome: "observed", observed: result.value };
    }
    if (now() >= deadlineAtMs) return { outcome: "timedOut" };
    await sleep(Math.min(pollIntervalMs, Math.max(deadlineAtMs - now(), 1)));
  }
}

// A single bounded wait: poll `probe()` until it returns a defined value,
// the process exits, a cancellation lands, or `timeoutMs` elapses. Mirrors
// readiness.mjs's bounded-wait invariant (timeoutMs, waitedMs <= timeoutMs,
// timedOut) instead of redefining it. `pollForObserved`'s own deadline check
// (driven by the driver's injected clock) is what bounds every ordinary
// case, including a probe that keeps responding but never with a defined
// value. The real (non-injected) timer raced alongside it here is a
// last-resort backstop for the one case that check can never reach: a
// `probe()` call whose returned promise never settles at all, not even to
// `undefined` — nothing short of a genuine, driver-independent timer can
// interrupt an `await` on a promise that never resolves.
async function boundedWait(entry, timeoutMs, pollIntervalMs, probe) {
  const { now } = entry;
  const startedAtMs = now();
  const deadlineAtMs = startedAtMs + timeoutMs;
  let backstopTimer;
  const backstop = new Promise((resolve) => {
    backstopTimer = setTimeout(
      () => resolve({ outcome: "timedOut" }),
      timeoutMs + 50,
    );
  });
  try {
    const result = await Promise.race([
      pollForObserved(entry, deadlineAtMs, pollIntervalMs, probe),
      backstop,
    ]);
    if (result.outcome === "timedOut") {
      return { outcome: "timedOut", waitedMs: timeoutMs };
    }
    const waitedMs = Math.min(now() - startedAtMs, timeoutMs);
    return { ...result, waitedMs };
  } finally {
    clearTimeout(backstopTimer);
  }
}

// Terminates one already-spawned process exactly once: SIGTERM, a bounded
// grace wait, SIGKILL if it has not exited by then, and a second bounded
// wait up to this round's overall stop deadline. Never sends a second signal
// once `entry.exitInfo` is already recorded — including when it was recorded
// before `terminate` was ever called — and never waits past that deadline:
// an exit that genuinely never arrives resolves as `confirmed: false` rather
// than hanging the caller forever.
async function terminate(entry) {
  if (entry.exitInfo) return { confirmed: true, exitInfo: entry.exitInfo };
  const child = entry.process;
  const exited = waitForExit(entry);
  const stopTimeoutMs = entry.stopTimeoutMs;
  const graceMs = Math.min(entry.stopGraceMs, stopTimeoutMs);

  try {
    child.kill("SIGTERM");
  } catch {
    // Treat as already gone; the exit observation (or the escalation below)
    // is what actually settles this, not the kill() call's own outcome.
  }

  const afterTerm = await Promise.race([
    exited.then((exitInfo) => ({ settled: true, exitInfo })),
    entry.sleep(graceMs).then(() => ({ settled: false })),
  ]);
  if (afterTerm.settled)
    return { confirmed: true, exitInfo: afterTerm.exitInfo };

  if (!entry.exitInfo) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone; the exit observation below is authoritative.
    }
  }

  const remainingMs = Math.max(stopTimeoutMs - graceMs, 0);
  const afterKill = await Promise.race([
    exited.then((exitInfo) => ({ settled: true, exitInfo })),
    entry.sleep(remainingMs).then(() => ({ settled: false })),
  ]);
  return afterKill.settled
    ? { confirmed: true, exitInfo: afterKill.exitInfo }
    : { confirmed: false };
}

// Releases the one process resource this entry owns. Memoized on
// `entry.releasePromise`, set synchronously before any `await` inside this
// function's own call frame, so a duplicate `stopRuntime`, a `cancelRuntime`
// racing a late failure, and a cancellation landing immediately after a
// passing pre-start probe all converge on exactly one termination attempt
// and share its one outcome, instead of each independently signalling (or
// waiting on) the process.
function release(entry) {
  if (entry.releasePromise) return entry.releasePromise;
  entry.releasePromise = (async () => {
    if (!entry.process) return { confirmed: true };
    const result = await terminate(entry);
    entry.detachExitTracking?.();
    return result;
  })();
  return entry.releasePromise;
}

// Commits the first terminal result written for an entry still `starting`
// and discards every later writer's own locally-computed result in favor of
// it. The check-and-write is entirely synchronous (no `await` inside this
// function), so two logical flows that both reach this point after awaiting
// the same shared `release()` promise can never both "win" — whichever
// resumes first commits, and the other reads back that exact same result.
function settleStarting(entry, result) {
  if (entry.status === "starting") {
    entry.status = result.status;
    entry.result = result;
  }
  return entry.result;
}

function outcome(status, extra = {}) {
  return { ok: status === "ready" || status === "stopped", status, ...extra };
}

/**
 * The single control entry point COMPOSE calls to bring up one isolated
 * Asterisk process for this round. Validates the caller's isolation claim
 * and build attestation (reusing readiness.mjs's checkBuild — this module
 * never re-derives a version/package verdict), spawns via the injected
 * driver, and bounds the wait for pre-start readiness (reusing
 * checkPreStart). Never registers a second process under a namespace hash
 * that has already been used, so one round can never adopt, double-start, or
 * clean up a process that belongs to a different round. Also never adopts a
 * process handle this module has already claimed under any namespace — a
 * driver that hands back an existing or foreign-round handle is rejected
 * before any listener is attached or any signal is ever sent to it.
 */
export async function startRuntime(request) {
  requestShape(request, "request");
  const { isolation, build, driver, readyTimeoutMs } = request;
  const stopTimeoutMs = request.stopTimeoutMs ?? readyTimeoutMs;
  const { runNamespaceHash, candidateSha } = isolation;

  if (registry.has(runNamespaceHash)) {
    return outcome("failed", {
      reason: "namespace_already_used",
      runNamespaceHash,
      candidateSha,
    });
  }

  const buildResult = checkBuild(build, "request.build", runNamespaceHash);
  if (buildResult.status !== "pass") {
    // Claim the namespace even on a build rejection so a second attempt under
    // the same hash cannot race a first attempt that merely failed early.
    const result = outcome("failed", {
      reason: "build_rejected",
      build: buildResult,
      runNamespaceHash,
      candidateSha,
    });
    registry.set(runNamespaceHash, {
      status: "failed",
      process: null,
      exitInfo: undefined,
      exitWaiters: [],
      releasePromise: Promise.resolve({ confirmed: true }),
      candidateSha,
      result,
    });
    return result;
  }

  const now = driver.now ?? defaultNow;
  const sleep = driver.sleep ?? defaultSleep;
  const pollIntervalMs = driver.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const stopGraceMs = driver.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;

  let resolveCancelSignal;
  const entry = {
    status: "starting",
    process: null,
    cancelRequested: false,
    cancelSignal: new Promise((resolve) => {
      resolveCancelSignal = resolve;
    }),
    exitInfo: undefined,
    exitWaiters: [],
    detachExitTracking: null,
    releasePromise: null,
    stopPromise: null,
    now,
    sleep,
    stopGraceMs,
    stopTimeoutMs,
    candidateSha,
    result: null,
  };
  entry.resolveCancelSignal = resolveCancelSignal;
  registry.set(runNamespaceHash, entry);

  let child;
  try {
    child = driver.spawn();
  } catch (error) {
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "spawn_failed",
        detail: error instanceof Error ? error.message : String(error),
        runNamespaceHash,
        candidateSha,
      }),
    );
  }

  if (claimedProcesses.has(child)) {
    // An existing, foreign-round, or otherwise reused handle. This round
    // never had its own process — nothing to release, and no signal is ever
    // sent to a handle whose ownership was never confirmed as this round's.
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "process_handle_reused",
        runNamespaceHash,
        candidateSha,
      }),
    );
  }
  claimedProcesses.add(child);
  entry.process = child;
  attachExitTracking(entry, child);

  const probe = async () => driver.probePreStart(child);
  const wait = await boundedWait(entry, readyTimeoutMs, pollIntervalMs, probe);

  if (wait.outcome === "cancelled") {
    const released = await release(entry);
    return settleStarting(
      entry,
      released.confirmed
        ? outcome("cancelled", { runNamespaceHash, candidateSha })
        : outcome("failed", {
            reason: "cancel_timeout",
            runNamespaceHash,
            candidateSha,
          }),
    );
  }

  if (wait.outcome === "exited") {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "process_exited_before_ready",
        detail: wait.exitInfo,
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

  if (wait.outcome === "probeError") {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "pre_start_probe_error",
        detail:
          wait.error instanceof Error ? wait.error.message : String(wait.error),
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

  if (wait.outcome === "timedOut") {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "ready_timeout",
        waitedMs: wait.waitedMs,
        timeoutMs: readyTimeoutMs,
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

  const preStartResult = checkPreStart(
    wait.observed,
    "request.preStart",
    runNamespaceHash,
  );
  if (preStartResult.status !== "pass") {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "pre_start_rejected",
        preStart: preStartResult,
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

  return settleStarting(
    entry,
    outcome("ready", {
      build: buildResult,
      preStart: preStartResult,
      waitedMs: wait.waitedMs,
      runNamespaceHash,
      candidateSha,
    }),
  );
}

/**
 * Cancels an in-flight startRuntime() for this namespace before it becomes
 * ready, releasing its process exactly once. A no-op (returning the already
 * -known terminal/ready result) once startRuntime() has already resolved; a
 * clean rejection for a namespace this module never registered, so a cancel
 * call for one round can never reach into another round's process. If the
 * process does not confirm its exit within this round's stop deadline, the
 * namespace settles as `failed`/`cancel_timeout` rather than falsely
 * reporting `cancelled`.
 */
export async function cancelRuntime(runNamespaceHash) {
  const entry = registry.get(runNamespaceHash);
  if (!entry) {
    return outcome("failed", { reason: "unknown_namespace", runNamespaceHash });
  }
  if (entry.status !== "starting") {
    return (
      entry.result ??
      outcome(entry.status, { runNamespaceHash, alreadyResolved: true })
    );
  }
  entry.cancelRequested = true;
  entry.resolveCancelSignal();
  const released = await release(entry);
  return settleStarting(
    entry,
    released.confirmed
      ? outcome("cancelled", {
          runNamespaceHash,
          candidateSha: entry.candidateSha,
        })
      : outcome("failed", {
          reason: "cancel_timeout",
          runNamespaceHash,
          candidateSha: entry.candidateSha,
        }),
  );
}

/**
 * Stops a runtime that has already reached "ready", releasing its process
 * exactly once. Memoized on `entry.stopPromise`, set synchronously before any
 * `await`, so two `stopRuntime` calls issued back-to-back without awaiting
 * between them (a duplicate stop racing itself) always resolve to the exact
 * same result instead of each independently computing — and possibly
 * disagreeing on — the outcome. A namespace this module never registered, or
 * one still mid-start, is rejected without any attempt to resolve it to a
 * process. If the process does not confirm its exit within this round's stop
 * deadline, the result is `failed`/`stop_timeout` rather than a false
 * `stopped`.
 */
export async function stopRuntime(runNamespaceHash) {
  const entry = registry.get(runNamespaceHash);
  if (!entry) {
    return outcome("failed", { reason: "unknown_namespace", runNamespaceHash });
  }
  if (entry.stopPromise) return entry.stopPromise;
  if (entry.status === "starting") {
    return outcome("failed", { reason: "not_ready", runNamespaceHash });
  }
  if (entry.status !== "ready") {
    // Already failed, cancelled, or stopped by an earlier call.
    return entry.result;
  }
  entry.stopPromise = (async () => {
    const released = await release(entry);
    const result = released.confirmed
      ? outcome("stopped", {
          runNamespaceHash,
          candidateSha: entry.candidateSha,
        })
      : outcome("failed", {
          reason: "stop_timeout",
          runNamespaceHash,
          candidateSha: entry.candidateSha,
        });
    entry.status = result.status;
    entry.result = result;
    return result;
  })();
  return entry.stopPromise;
}

/**
 * Read-only status snapshot for a namespace this module has seen, or
 * `undefined` for one it has not. Never exposes the process handle itself.
 */
export function inspectRuntime(runNamespaceHash) {
  const entry = registry.get(runNamespaceHash);
  if (!entry) return undefined;
  return { status: entry.status, candidateSha: entry.candidateSha };
}
