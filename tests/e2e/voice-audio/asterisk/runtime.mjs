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

function defaultNow() {
  return Date.now();
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// A single bounded wait: poll `probe()` until it returns a defined value or
// `timeoutMs` elapses. Mirrors readiness.mjs's bounded-wait invariant
// (timeoutMs, waitedMs <= timeoutMs, timedOut) instead of redefining it.
async function boundedWait(now, sleep, timeoutMs, pollIntervalMs, probe) {
  const startedAtMs = now();
  for (;;) {
    const observed = await probe();
    const waitedMs = Math.min(now() - startedAtMs, timeoutMs);
    if (observed !== undefined) return { observed, waitedMs, timedOut: false };
    if (waitedMs >= timeoutMs)
      return { observed: undefined, waitedMs, timedOut: true };
    await sleep(Math.min(pollIntervalMs, timeoutMs - waitedMs));
  }
}

// Terminate one already-spawned process: SIGTERM, bounded wait, then SIGKILL
// if it has not exited by `graceMs`. Resolves only once the process has
// actually signalled "exit" (or immediately, if it already had).
function terminate(child, graceMs, sleep) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone; the "exit" listener (or the fallback below) settles this.
    }
    sleep(graceMs).then(() => {
      if (settled) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    });
  });
}

// Releases the one process resource this entry owns. Idempotent: the first
// caller performs the actual kill/wait; every later caller (a duplicate stop,
// a cancel racing a failure path, etc.) observes `released` already set and
// returns immediately without touching the process a second time.
async function release(entry) {
  if (entry.released) return;
  entry.released = true;
  if (!entry.process) return;
  await terminate(entry.process, entry.stopGraceMs, entry.sleep);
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
 * clean up a process that belongs to a different round.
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
      released: true,
      process: null,
      candidateSha,
      result,
    });
    return result;
  }

  const now = driver.now ?? defaultNow;
  const sleep = driver.sleep ?? defaultSleep;
  const pollIntervalMs = driver.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const stopGraceMs = driver.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;

  const entry = {
    status: "starting",
    released: false,
    process: null,
    cancelRequested: false,
    sleep,
    stopGraceMs: Math.min(stopGraceMs, stopTimeoutMs),
    candidateSha,
    result: null,
  };
  registry.set(runNamespaceHash, entry);

  let child;
  try {
    child = driver.spawn();
  } catch (error) {
    entry.released = true;
    entry.status = "failed";
    entry.result = outcome("failed", {
      reason: "spawn_failed",
      detail: error instanceof Error ? error.message : String(error),
      runNamespaceHash,
      candidateSha,
    });
    return entry.result;
  }
  entry.process = child;

  let earlyExit;
  const onExit = (code, signal) => {
    earlyExit = { code: code ?? null, signal: signal ?? null };
  };
  const onError = (error) => {
    earlyExit = {
      error: error instanceof Error ? error.message : String(error),
    };
  };
  child.once("exit", onExit);
  child.once("error", onError);

  let wait;
  try {
    wait = await boundedWait(
      now,
      sleep,
      readyTimeoutMs,
      pollIntervalMs,
      async () => {
        if (entry.cancelRequested) return { cancelled: true };
        if (earlyExit) return { earlyExit };
        return driver.probePreStart(child);
      },
    );
  } finally {
    child.removeListener("exit", onExit);
    child.removeListener("error", onError);
  }

  // A concurrent cancelRuntime() may have flipped this flag (and possibly
  // already released the process) at any point up to and including after the
  // last probe observed a pass — re-check the flag itself rather than only
  // the probe's last snapshot, so a cancellation landing right after a
  // successful probe can never be reported as "ready".
  if (entry.cancelRequested) {
    await release(entry);
    if (entry.status === "starting") {
      entry.status = "cancelled";
      entry.result = outcome("cancelled", { runNamespaceHash, candidateSha });
    }
    return entry.result;
  }

  if (wait.observed?.earlyExit) {
    await release(entry);
    entry.status = "failed";
    entry.result = outcome("failed", {
      reason: "process_exited_before_ready",
      detail: wait.observed.earlyExit,
      runNamespaceHash,
      candidateSha,
    });
    return entry.result;
  }

  if (wait.timedOut) {
    await release(entry);
    entry.status = "failed";
    entry.result = outcome("failed", {
      reason: "ready_timeout",
      waitedMs: wait.waitedMs,
      timeoutMs: readyTimeoutMs,
      runNamespaceHash,
      candidateSha,
    });
    return entry.result;
  }

  const preStartResult = checkPreStart(
    wait.observed,
    "request.preStart",
    runNamespaceHash,
  );
  if (preStartResult.status !== "pass") {
    await release(entry);
    entry.status = "failed";
    entry.result = outcome("failed", {
      reason: "pre_start_rejected",
      preStart: preStartResult,
      runNamespaceHash,
      candidateSha,
    });
    return entry.result;
  }

  entry.status = "ready";
  entry.result = outcome("ready", {
    build: buildResult,
    preStart: preStartResult,
    waitedMs: wait.waitedMs,
    runNamespaceHash,
    candidateSha,
  });
  return entry.result;
}

/**
 * Cancels an in-flight startRuntime() for this namespace before it becomes
 * ready, releasing its process exactly once. A no-op (returning the already
 * -known terminal/ready result) once startRuntime() has already resolved; a
 * clean rejection for a namespace this module never registered, so a cancel
 * call for one round can never reach into another round's process.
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
  await release(entry);
  if (entry.status === "starting") {
    entry.status = "cancelled";
    entry.result = outcome("cancelled", {
      runNamespaceHash,
      candidateSha: entry.candidateSha,
    });
  }
  return entry.result;
}

/**
 * Stops a runtime that has already reached "ready", releasing its process
 * exactly once. Calling this again for the same namespace (a duplicate stop)
 * returns the first call's result without touching the process a second
 * time. A namespace this module never registered, or one still mid-start, is
 * rejected without any attempt to resolve it to a process.
 */
export async function stopRuntime(runNamespaceHash) {
  const entry = registry.get(runNamespaceHash);
  if (!entry) {
    return outcome("failed", { reason: "unknown_namespace", runNamespaceHash });
  }
  if (entry.status === "starting") {
    return outcome("failed", { reason: "not_ready", runNamespaceHash });
  }
  if (entry.status !== "ready") {
    // Already failed, cancelled, or stopped by an earlier call.
    return entry.result;
  }
  await release(entry);
  entry.status = "stopped";
  entry.result = outcome("stopped", {
    runNamespaceHash,
    candidateSha: entry.candidateSha,
  });
  return entry.result;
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
