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
// Headroom added on top of a caller-supplied deadline for `terminate()`'s
// own stop/cancel backstop timer only. `boundedWait`'s ready-wait backstop
// deliberately does *not* use this (see the round-6 F3 fix below): any
// positive headroom there is itself a window in which a probe that
// resolves after the caller's own `timeoutMs` — however legitimate its
// value — could still be read back as a success, exactly the "treat the
// buffer as part of the success window" bug the round-6 review found. The
// stop/cancel path has no equivalent success-after-the-fact outcome to
// protect against (`terminate()` only ever reports confirmed-or-not), so
// its own small real-timer margin stays.
const BACKSTOP_HEADROOM_MS = 50;

function fn(value, path) {
  check(typeof value === "function", path, "expected_function");
}

// Every caught-error-to-string conversion in this module goes through this
// one function — see the round-8 F2/F4 fix. A bare `String(error)` throws
// for a value with no usable `Symbol.toPrimitive`/`toString` at all (e.g.
// `Object.create(null)`, which a driver's `probePreStart` is free to reject
// with), and a throw from *this* formatting step, inside an already-caught
// -error branch that exists solely to report a bounded failure, must never
// itself escape uncaught and leave `entry.spawnOutcome` pending forever.
function describeError(error) {
  try {
    if (error instanceof Error) return error.message;
    return String(error);
  } catch {
    return "non_stringifiable_error";
  }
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

// The trusted boundary for whatever `driver.spawn()` hands back. This module
// cannot prove a handle corresponds to a genuinely new OS process it never
// controlled before (that is the authorized, already-isolated driver's own
// job, same as the `isolated_hosted` claim itself) — but it can and does
// require a stable identity (`pid`) it can dedupe on, instead of trusting
// the returned handle's own JS object identity. A driver that hands back a
// *different* JS wrapper object aliasing a `pid` this module has already
// claimed — under this namespace or any other this module instance has ever
// registered — is rejected exactly like a literal repeated handle; neither
// ever reaches a listener or a signal. See the F1 fix in runtime.md.
//
// `shape()` is not reused here: it requires a plain data object, but a real
// `child_process.ChildProcess` (and this module's own `once`/`removeListener`
// /`kill` contract) is necessarily a class instance with methods on its
// prototype, not an own-properties-only record.
// Reading `child.pid` is a property access on a caller-supplied handle, not
// a call into this module's own code — a driver handle whose `pid` is
// itself a throwing getter is exactly as untrusted as one with no `pid` at
// all, and must settle the same `process_identity_missing` way: resolved,
// terminal, unsignalled. Never let that throw escape uncaught into
// `startRuntime` (which would leave `entry.spawnOutcome` forever pending,
// hanging any later `release()`), see the round-6 F2/F4 fix.
function claimedProcessIdentity(child) {
  try {
    if (
      child === null ||
      typeof child !== "object" ||
      typeof child.once !== "function" ||
      typeof child.removeListener !== "function" ||
      typeof child.kill !== "function" ||
      !Number.isSafeInteger(child.pid) ||
      child.pid <= 0
    ) {
      return undefined;
    }
    return child.pid;
  } catch {
    return undefined;
  }
}

// The sole, one-shot judgment of whether a handle `driver.spawn()` just
// returned belongs to a different execution than this round's own — see the
// round-8 F1 fix. Every prior round's fix tried to detect this *after the
// fact*, by re-reading `probePreStart`'s own evidence once it disagreed with
// this round's `runNamespaceHash` — but that evidence is this module's
// judgment of whether the process it already owns is *healthy*, not a
// second opinion on who owns it, and a driver's readiness probe can be
// slow, wrong, or racing a cancel/deadline/exit for reasons that have
// nothing to do with which execution actually spawned the handle. Checked
// here, exactly once, synchronously, immediately on `driver.spawn()`'s own
// return — before `claimedProcessIdentity`, before any listener is
// attached, before `probePreStart` is ever called even a single time — so
// no later timing, cancellation, exit, or probe-evidence race can ever
// cause a signal to reach a handle this check has already rejected.
//
// Fail-closed (see the round-11 F1 fix): a handle that is an object at all
// must *explicitly* expose all three of `environment`/`runNamespaceHash`/
// `candidateSha` — own-property or inherited, checked with `in` — each
// exactly matching this round's own authorized target. A prior round's own
// version of this check returned `false` ("no claim, judge solely by the
// pid/object-identity checks below") the instant any of the three was
// simply absent — but every ordinary test double in this file (and any real
// driver that happens not to self-report these) is exactly such a handle,
// and nothing about an *absent* self-report distinguishes "this module's
// own, genuinely new process, which just doesn't bother to self-report" from
// "an existing, foreign, production process the driver wrongly hands back
// under an unused `pid`, which also doesn't bother to self-report" — the
// same ambiguity a mismatching self-report already resolves against the
// handle. Missing any one of the three fields, a mismatch on any of them,
// or a throw while reading any of them (exactly as unverifiable as a
// mismatch) are now all "unclear or foreign ownership", rejected the same
// zero-signal way as a proven-foreign handle. See `isolation`'s own
// `environment`/`runNamespaceHash`/`candidateSha` fields this mirrors, and
// runtime.md's own updated statement of this boundary.
//
// Checked via the `in` operator (round-9 F1 fix), not `Object.hasOwn` — the
// round-8 fix's own `Object.hasOwn` check only ever matched a literal own
// *data* property; a self-report expressed as a `get environment()`
// accessor on a handle's own class/prototype (e.g.
// `class External extends FakeProcess { get environment() { return
// "production"; } }`, exactly the shape a driver double built as a class is
// most likely to use) is an *inherited* accessor property, which
// `Object.hasOwn` never sees — silently falling through to "makes no claim"
// and adopting a handle that, by its own `get environment()`, was already
// explicitly self-reporting foreign. `in` walks the whole prototype chain,
// so an accessor defined on a subclass's prototype is caught exactly like
// an own data property; nothing on `Object.prototype`/`EventEmitter
// .prototype` ever defines any of these three names, so a handle that
// truly makes no claim anywhere still correctly reports "no claim" either
// way.
//
// `authorized` is this round's own snapshot of `environment`/
// `runNamespaceHash`/`candidateSha` — three bare values captured *before*
// `driver.spawn()` is ever called (round-9 F1 fix), never the live
// `request.isolation` object itself. `driver.spawn()` is the caller's own
// closure and may hold (or be handed) that exact same `isolation` object by
// reference; comparing against it *after* `spawn()` has already run would
// let a driver that mutates its own captured `isolation.environment`/
// `runNamespaceHash`/`candidateSha` to match whatever foreign values it is
// about to hand back make this check compare a handle's self-report against
// values the very same call just rewrote to agree with it. Comparing
// against an immutable, already-captured snapshot instead closes that gap
// regardless of anything `spawn()` itself does to the object it closed
// over.
function foreignAtSpawn(child, authorized) {
  if (child === null || typeof child !== "object") return false;
  try {
    if (
      !("environment" in child) ||
      child.environment !== authorized.environment
    ) {
      return true;
    }
    if (
      !("runNamespaceHash" in child) ||
      child.runNamespaceHash !== authorized.runNamespaceHash
    ) {
      return true;
    }
    if (
      !("candidateSha" in child) ||
      child.candidateSha !== authorized.candidateSha
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

// One namespace hash is a single-use identity for exactly one controlled
// process, for the lifetime of this module instance (i.e. this test/worker
// process). It is never recycled across rounds and never read back by
// anything outside this file — COMPOSE only ever holds the hash it was given
// for its own round, never another round's.
const registry = new Map();

// Every process handle this module has ever taken ownership of from
// `driver.spawn()` (by JS object identity), across every namespace this
// module instance has ever registered. A `WeakSet`, not a `Set` — see the
// round-7 F1 resource fix: only `has`/`add`/`delete` are ever used here
// (never iterated). A strong-reference `Set` would keep every
// such handle (and anything it closes over) reachable forever purely
// because of this membership check; a `WeakSet` still rejects the exact
// same object if a driver ever hands it back again (that can only happen
// if the driver itself still holds its own strong reference, in which case
// this module retaining one too adds nothing), while letting a handle
// nothing else references become collectible once this module's own other
// fields (`entry.process`, `entry.spawnOutcome`) have already dropped
// theirs.
const claimedProcesses = new WeakSet();

// Every process handle this module has *ever* adopted, for the lifetime of
// this module instance — unlike `claimedProcesses`/`claimedProcessIds`
// (both cleared once an entry's exit is confirmed, so a later round may
// legitimately reuse a freed OS `pid` under a *different*, genuinely new
// handle, see the round-4 F1 fix), this record is never cleared. A driver
// that hands back the exact same, already-adopted-and-released object again
// — even long after this module released it — is a replay, not a new
// process (a genuinely new OS process cannot reuse a JS object, only a
// `pid`); it is rejected exactly like a currently-claimed handle, without
// ever attaching a listener or sending it a signal. See the round-5 F1 fix.
const everAdoptedProcesses = new WeakSet();

// Every handle `driver.spawn()` has *ever* returned to this module
// instance, regardless of whether this module went on to adopt it — see
// the round-10 F1 fix. `everAdoptedProcesses` above only remembers handles
// that passed every ownership check and were legitimately claimed; a
// handle a *different*, earlier namespace's own `spawn()` already offered
// and this module *rejected* (e.g. for self-reporting that earlier
// namespace's own foreign identity, never this one's) is still a handle a
// driver has shown this module once already. Without this record, a later
// namespace whose own `isolation` happens to match whatever that exact
// object's self-report currently claims — whether because a driver
// mutated it, or because it is the same already-existing, non-isolated
// instance replayed under a name that now happens to agree — would pass
// `foreignAtSpawn` cleanly and be legitimately adopted, exactly the
// "existing instance eventually gets waved through" gap a prior round's
// own test for this scenario encoded as correct. Whether this module has
// already been shown a given object, under any namespace, for any reason,
// is judged independently of — and before — whatever that object
// currently claims about itself; see the rejection gate in `startRuntime`
// that reads this set immediately after every `driver.spawn()` call.
const everOfferedProcesses = new WeakSet();

// Every process *identity* (`pid`) this module has ever taken ownership of,
// independent of which JS wrapper object reported it. This is what actually
// closes the F1 gap `claimedProcesses` alone cannot: two distinct `spawn()`
// return values that report the same `pid` are the same underlying process
// no matter how many different wrapper objects a driver hands out for it.
// An entry is removed again the instant its process's exit is *confirmed*
// (never merely attempted) — see `releaseClaimedIdentity` and the round-4 F1
// fix: an OS `pid` is eventually recycled, and permanently remembering every
// pid this module instance has ever claimed would reject a genuinely new,
// unrelated process that later reuses one, leaving that real process
// unmanaged (nothing else will ever signal a handle this module has
// labelled `process_handle_reused`).
const claimedProcessIds = new Set();

// Releases this module's claim on a process identity once (and only once)
// its exit has actually been confirmed, so a later, genuinely different OS
// process that happens to reuse the same now-free `pid` is never mistaken
// for a reused handle. Never called for an attempt whose exit was never
// confirmed (e.g. `stop_timeout`/`cancel_timeout`) — that process may still
// be alive, and this module must keep refusing to adopt/signal any handle
// that later claims its identity.
function releaseClaimedIdentity(entry) {
  if (entry.process) claimedProcesses.delete(entry.process);
  if (entry.processId !== undefined) claimedProcessIds.delete(entry.processId);
}

function defaultNow() {
  return Date.now();
}

// Cancelable so the poll-cadence race in `pollForObserved` can clear this
// real timer the instant a different branch (cancel/exit/abort) wins,
// instead of leaving it to fire on its own later — see the round-4 F2
// resource-leak fix. A custom injected `driver.sleep` is never assumed to
// support this; only this module's own default clock needs to self-clean.
function defaultSleep(ms) {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  promise.cancel = () => clearTimeout(timer);
  return promise;
}

// A single real, cancelable timer — never the injected `driver.sleep` — used
// only by `terminate()`'s own grace/kill waits (see the F2 fix). Safety
// -critical cleanup must never depend on a driver-supplied clock that could
// itself be broken or hung; calling `.cancel()` once the race that started it
// has already settled some other way is what keeps a confirmed-early exit
// from leaving a dangling `Timeout` resource behind.
function delay(ms) {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  promise.cancel = () => clearTimeout(timer);
  return promise;
}

function flushWaiters(waiters, info) {
  const pending = waiters.splice(0, waiters.length);
  for (const resolve of pending) resolve(info);
}

// Records this entry's process termination signal exactly once, for the
// entry's entire lifetime (not just while a particular wait is in flight).
// Two independent signals are tracked, never conflated:
//  - `exitInfo` is set **only** by a real "exit" event. This is the sole
//    proof `terminate()` ever accepts that the process has actually
//    terminated — see the F2 fix: an "error" event (e.g. a failed `kill()`
//    call) is never treated as confirmation that the process is gone.
//  - `terminalInfo` is set by either "exit" or "error", and is what ends the
//    pre-start readiness wait early (an error while waiting to become ready
//    is still a failed attempt, matching this module's original behavior).
// Every later consumer — a concurrent boundedWait, a stop arriving after
// natural exit, a cancel racing a late failure — reads the same single
// observation instead of each wiring up its own transient listener that can
// miss an event emitted outside its own narrow attachment window.
// A driver-supplied handle is untrusted beyond the minimal contract this
// module itself requires: `once`/`removeListener`/`kill` could throw, or be
// missing entirely. A throwing `once()` must never propagate out of
// `attachExitTracking` uncaught (it would otherwise unwind straight out of
// `startRuntime` before `resolveSpawnOutcome` is ever called, leaving
// `release()`'s own `await entry.spawnOutcome` pending forever — see the
// round-4 F2/F4 fix); a throwing `removeListener()` must never do the same
// to `release()`'s own cleanup. Both failure modes are swallowed here and
// reported back to the caller as a plain boolean, never thrown.
function safeAttach(child, event, handler, once) {
  try {
    if (once) child.once(event, handler);
    else child.on(event, handler);
    return true;
  } catch {
    return false;
  }
}

function safeDetach(child, event, handler, attached) {
  if (!attached) return;
  try {
    child.removeListener(event, handler);
  } catch {
    // Already-broken cleanup never blocks the rest of release() — the
    // caller still gets a bounded result either way.
  }
}

// Every handle this module has ever attached the best-effort "error" guard
// (below) to, independent of how many times that same handle is later
// rejected again (e.g. a replayed, already-released handle offered back
// under several different new namespaces — see `everAdoptedProcesses`).
// Without this, each repeated rejection of the exact same object would
// stack another no-op listener onto it, growing without bound. See the
// round-6 F2 resource fix. A `WeakMap` to the guard's own `reattach`
// closure, not merely a `WeakSet` — see `revokeUnlistenedErrorGuard`,
// round-9 F2 fix: a handle rejected once (while genuinely unowned) and
// later legitimately adopted by a different, later attempt needs this
// best-effort listener *removed*, not left to stack a second, permanent
// listener alongside the real one `attachExitTracking` is about to attach.
const guardedProcesses = new WeakMap();

// A handle this module refuses to adopt (a reused/aliased identity, or no
// verifiable pid at all) never gets exit tracking or a signal — but if it
// later emits an unsolicited, asynchronous "error" event on its own with no
// listener at all, Node's EventEmitter throws that as an uncaught exception
// process-wide. A single best-effort no-op listener prevents that crash
// without this module taking on any other responsibility for a handle it
// never claimed ownership of. Idempotent: attaches at most once per handle,
// no matter how many times that same handle is later offered and rejected
// again. See the round-4 F2/F4 fix and the round-6 F2 resource fix.
function guardAgainstUnlistenedError(child) {
  // A rejected handle is never assumed to be a real object at all — a
  // driver that hands back `null`/`undefined` (or any other primitive) from
  // `spawn()` has nothing to guard: `WeakSet.add` itself throws
  // "Invalid value used in weak set" for a non-object, and letting that
  // escape here (uncaught, before `resolveSpawnOutcome` is ever called)
  // would hang every later `release()` awaiting this attempt's
  // `spawnOutcome` forever — the exact `process_identity_missing`-adjacent
  // regression the round-7 F2/F4 fix closes. See the `claimedProcessIdentity`
  // null/undefined-child case above, which this call site must tolerate.
  if (child === null || typeof child !== "object") return;
  if (guardedProcesses.has(child)) return;
  // Must survive more than one unsolicited "error" over this handle's
  // lifetime — a single `.once` listener is consumed by the first and
  // leaves the second with none, which Node's EventEmitter throws as an
  // uncaught exception. See the round-7 F2/F4 fix. This module's only
  // documented minimal handle contract (`claimedProcessIdentity`, above)
  // requires `once`/`removeListener`/`kill`, never `on` — a handle this
  // module refuses to adopt is never assumed to offer more than that
  // minimum, so this re-attaches itself via `.once` again each time it
  // fires, rather than relying on `.on`. The re-attach happens
  // synchronously from inside the very listener Node is already invoking
  // for this event, so there is never a gap where this handle has zero
  // "error" listeners between one emission and the next.
  const reattach = () => {
    safeAttach(child, "error", reattach, true);
  };
  guardedProcesses.set(child, reattach);
  reattach();
}

// Removes a previously-attached best-effort guard listener from a handle
// this module is *now* about to take real ownership of — see the round-9
// F2 fix. A handle rejected once (while genuinely unowned by anything —
// e.g. a different round's own identity, offered to a round that never
// adopts it) gets this guard so an unsolicited "error" cannot crash the
// process; if a *later* attempt's `driver.spawn()` then hands back that
// exact same object and this module legitimately adopts it,
// `attachExitTracking`'s own real "error" listener must replace the guard,
// not stack alongside it — a guard listener nothing ever removes again
// would otherwise remain permanently attached even after this new, true
// owner's own clean release.
function revokeUnlistenedErrorGuard(child) {
  const reattach = guardedProcesses.get(child);
  if (reattach === undefined) return;
  guardedProcesses.delete(child);
  safeDetach(child, "error", reattach, true);
}

function attachExitTracking(entry, child) {
  const onExit = (code, signal) => {
    const info = { code: code ?? null, signal: signal ?? null };
    if (!entry.exitInfo) {
      entry.exitInfo = info;
      flushWaiters(entry.exitWaiters, info);
      // The pid is free the instant exit is confirmed — see the round-4 F1
      // fix. Natural exit while still `ready` (before any stop/cancel call)
      // must release the claim here; `release()` below is a no-op repeat.
      releaseClaimedIdentity(entry);
      // A `release()` that already gave up waiting (`stop_timeout`/
      // `cancel_timeout`) never detaches tracking or drops `entry.process`
      // itself — see `release()`'s own comment: doing so on a merely
      // *attempted* stop would permanently lose the ability to react to a
      // real, later exit. This exit *is* that later arrival: perform the
      // exact same detach-and-drop `release()`'s own confirmed branch would
      // have done, exactly once, without touching the stop/cancel result
      // that already settled (and was already reported) as timed out. See
      // the round-6 F2 resource fix.
      if (entry.lateCleanupPending) {
        entry.lateCleanupPending = false;
        entry.detachExitTracking?.();
        entry.detachExitTracking = null;
        entry.process = null;
      }
    }
    if (!entry.terminalInfo) {
      entry.terminalInfo = info;
      flushWaiters(entry.terminalWaiters, info);
    }
  };
  // `.on`, never `.once`: a process whose `kill()` errors on SIGTERM *and*
  // again on the SIGKILL escalation must have a listener for both — a
  // `.once` listener consumed by the first "error" leaves the second with
  // none, which Node's EventEmitter throws as an uncaught exception. The
  // `if (!entry.terminalInfo)` guard below already makes every firing after
  // the first a harmless no-op. See the round-4 F2/F4 fix.
  const onError = (error) => {
    if (!entry.terminalInfo) {
      const info = {
        error: describeError(error),
      };
      entry.terminalInfo = info;
      flushWaiters(entry.terminalWaiters, info);
    }
  };
  // This exact object may already carry a best-effort guard listener from
  // an earlier, different namespace's rejected attempt (e.g. the round-9 F1
  // "existing instance" case: a different round's own `spawn()` handed back
  // this same object first, correctly rejected while genuinely unowned,
  // before *this* attempt's own `spawn()` legitimately adopted it) — see
  // the round-9 F2 fix. Revoke it before attaching the real listener below,
  // so this attempt's own permanent "error" listener replaces it instead of
  // stacking alongside it.
  revokeUnlistenedErrorGuard(child);
  const exitAttached = safeAttach(child, "exit", onExit, true);
  const errorAttached = safeAttach(child, "error", onError, false);
  entry.detachExitTracking = () => {
    safeDetach(child, "exit", onExit, exitAttached);
    safeDetach(child, "error", onError, errorAttached);
  };
  if (!errorAttached) {
    // The real "error" listener above failed to attach; this round is
    // about to fail for lack of monitoring (see the caller's
    // process_monitoring_unavailable check) regardless, but this module
    // never leaves a handle it has touched with zero listeners at all —
    // guard against an unsolicited later "error" crashing the process. See
    // the round-5 F2/F4 fix.
    guardAgainstUnlistenedError(child);
  }
  // Both "exit" and "error" tracking must have attached successfully for
  // this module to ever safely report "ready": a handle it cannot reliably
  // watch going forward (e.g. one whose real exit it could never actually
  // observe) must never be reported ready, no matter what its pre-start
  // probe says. See the round-5 F2/F4 fix.
  return exitAttached && errorAttached;
}

// Resolves once this entry's process has been observed to truly exit, or
// immediately if that was already observed. Never attaches a new listener to
// the process itself — it only ever reads `entry.exitInfo`, which
// `attachExitTracking` is the sole writer of. This is the only signal
// `terminate()` ever accepts as confirmed termination.
function waitForExit(entry) {
  if (entry.exitInfo) return Promise.resolve(entry.exitInfo);
  return new Promise((resolve) => {
    entry.exitWaiters.push(resolve);
  });
}

// Resolves once this entry's process has exited *or* errored, or
// immediately if either was already observed. Used only by the pre-start
// readiness wait, where either outcome ends the attempt as a failure.
function waitForTerminal(entry) {
  if (entry.terminalInfo) return Promise.resolve(entry.terminalInfo);
  return new Promise((resolve) => {
    entry.terminalWaiters.push(resolve);
  });
}

// Polls `probe()` until it reports a defined value, the process is observed
// to exit/error, a cancellation lands, `deadlineAtMs` passes, or `abort`
// fires (see the round-4 F3 fix below) — whichever first. Every per-
// iteration wait — the probe call itself, and (see the round-3 F3 fix) the
// poll-cadence sleep between probes — races the same permanent exit/error
// observation, a promise-based cancel signal, and `abort.signal`, so
// neither a probe that never resolves nor a sleep that outlasts a
// cancellation can hang this round's start, or its cancellation, past that
// cancellation actually having landed; and once `abort` fires this loop
// stops entirely rather than continuing to poll on a driver clock that
// cannot be trusted to ever reach `deadlineAtMs` on its own. Uses the
// driver's own injected clock throughout, so its timing matches the rest of
// this round exactly.
//
// `realDeadlineAtMs` is checked inline, every loop iteration, against this
// module's own real `Date.now()` — never the injected driver clock. See the
// round-5 F3 (deadline) fix: a driver whose `now()` never advances, paired
// with a `sleep()` that resolves immediately rather than after a real
// delay, lets this loop spin through many iterations purely in microtask
// -land. Real wall-clock time still passes (each iteration costs real CPU
// time), but a spin that never yields to a macrotask never reaches the
// event loop's timer phase either — so `boundedWait`'s own `setTimeout`
// -based `abort`/backstop, which can only ever fire once that phase is
// reached, can be starved of any chance to run even though real time well
// past its nominal delay has already elapsed. An inline check against the
// real clock, re-read on every iteration of this synchronous loop body
// (never dependent on a timer callback actually being invoked), closes that
// gap without weakening the driver-clock-based checks this function already
// does for every ordinary (non-starved) case.
async function pollForObserved(
  entry,
  deadlineAtMs,
  realDeadlineAtMs,
  pollIntervalMs,
  probe,
  abort,
) {
  const { now, sleep } = entry;
  const terminal = waitForTerminal(entry).then((terminalInfo) => ({
    kind: "terminal",
    terminalInfo,
  }));
  const cancelled = entry.cancelSignal.then(() => ({ kind: "cancelled" }));
  const timedOut = abort.signal.then(() => ({ kind: "timedOut" }));

  for (;;) {
    if (entry.cancelRequested) return { outcome: "cancelled" };
    if (entry.terminalInfo) {
      return { outcome: "exited", exitInfo: entry.terminalInfo };
    }
    if (abort.fired || Date.now() >= realDeadlineAtMs || now() >= deadlineAtMs)
      return { outcome: "timedOut" };

    const probed = probe()
      .then((value) => ({ kind: "probe", value }))
      .catch((error) => ({ kind: "probeError", error }));
    const result = await Promise.race([probed, terminal, cancelled, timedOut]);

    // Re-check after the race settles: a cancellation or a real exit/error
    // may have landed in the same tick as a probe value that was already in
    // flight, and neither may ever be reported back as success.
    if (entry.cancelRequested || result.kind === "cancelled") {
      return { outcome: "cancelled" };
    }
    if (result.kind === "terminal") {
      return { outcome: "exited", exitInfo: result.terminalInfo };
    }
    if (result.kind === "timedOut" || abort.fired)
      return { outcome: "timedOut" };
    if (result.kind === "probeError") {
      return { outcome: "probeError", error: result.error };
    }
    if (result.value !== undefined) {
      if (entry.terminalInfo) {
        return { outcome: "exited", exitInfo: entry.terminalInfo };
      }
      // A probe that only resolves after the deadline has already passed —
      // however legitimate the value it carries — is a timeout, not a late
      // success; the bounded-wait invariant never lets a tardy observation
      // win just because nothing else raced it to the deadline first.
      if (abort.fired || Date.now() > realDeadlineAtMs || now() > deadlineAtMs)
        return { outcome: "timedOut" };
      return { outcome: "observed", observed: result.value };
    }
    if (abort.fired || Date.now() >= realDeadlineAtMs || now() >= deadlineAtMs)
      return { outcome: "timedOut" };

    // The poll-cadence sleep itself must be interruptible: a bare
    // `await sleep(...)` here would let a cancellation, or an exit/error
    // observed while this sleep is in flight, sit unnoticed for up to one
    // whole poll interval before this loop's next top-of-loop check ever
    // ran. Racing it the same way as the probe call is what bounds a
    // cancellation's own latency to this interruption, not to
    // `pollIntervalMs` — see the round-3 F3 fix. `sleptPromise.cancel?.()`
    // clears this module's own default real timer the instant a different
    // branch wins instead of leaving it to fire on its own later — see the
    // round-4 F2 resource-leak fix; an injected driver clock with no
    // `.cancel()` of its own is simply left alone.
    const remainingMs = Math.max(deadlineAtMs - now(), 1);
    const sleptPromise = sleep(Math.min(pollIntervalMs, remainingMs));
    const slept = sleptPromise.then(() => ({ kind: "slept" }));
    const afterSleep = await Promise.race([
      slept,
      terminal,
      cancelled,
      timedOut,
    ]);
    sleptPromise.cancel?.();
    if (entry.cancelRequested || afterSleep.kind === "cancelled") {
      return { outcome: "cancelled" };
    }
    if (afterSleep.kind === "terminal") {
      return { outcome: "exited", exitInfo: afterSleep.terminalInfo };
    }
    if (afterSleep.kind === "timedOut" || abort.fired)
      return { outcome: "timedOut" };
  }
}

// A single bounded wait: poll `probe()` until it returns a defined value,
// the process exits/errors, a cancellation lands, or `timeoutMs` elapses.
// Mirrors readiness.mjs's bounded-wait invariant (timeoutMs, waitedMs <=
// timeoutMs, timedOut) instead of redefining it. `pollForObserved`'s own
// deadline check (driven by the driver's injected clock) is what bounds
// every ordinary case, including a probe that keeps responding but never
// with a defined value. The real (non-injected) timer raced alongside it
// here is a last-resort backstop for the cases that check can never reach on
// its own: a `probe()` call (or, see the round-3 F4 fix, the driver's own
// `now()`/`sleep()`) whose returned promise never settles at all, or that
// throws/rejects outside the probe-error path — nothing short of a genuine,
// driver-independent timer can bound a wait on a promise that never
// settles. The same timer also fires `abort` (see the round-4 F3 fix):
// without it, a `probePreStart` that only resolves *after* this backstop
// has already fired would let `pollForObserved`'s own loop keep running
// (and keep re-invoking the driver) indefinitely on a broken/stuck
// `now()`, long after this round has already concluded.
//
// Neither this backstop nor `realDeadlineAtMs` ever adds `BACKSTOP_HEADROOM_MS`
// — see the round-6 F3 fix: a probe that never settles at all previously
// waited `timeoutMs + BACKSTOP_HEADROOM_MS` (not the caller's own
// `timeoutMs`) before this module ever signalled it, and — worse — a probe
// that settles late with an otherwise-legitimate value anywhere inside that
// padded window could still be read back as "observed"/"ready", exactly
// the "treat the buffer as a success window" bug the round-6 review found.
// This backstop is bounded by the caller's own `timeoutMs`, full stop; a
// well-behaved injected clock's own in-loop checks (which run *before* this
// ever needs to fire) are what let it legitimately resolve any amount of
// virtual time earlier without ever racing this real timer at all.
async function boundedWait(entry, timeoutMs, pollIntervalMs, probe) {
  const { now } = entry;
  // A real, driver-independent deadline this module reads directly — never
  // through `entry.now` — so a poll loop that is spinning through many
  // iterations purely in microtask-land (see the round-5 F3 deadline fix)
  // is still bounded even while the macrotask-phase `backstop` timer below
  // is starved of any chance to actually fire its callback. Read *before*
  // the very first call to the injected `now()` just below — see the
  // round-8 F3 fix: `now()` is itself an external, untrusted call that can
  // take an arbitrary amount of genuine wall-clock time to simply return
  // (e.g. a synchronous busy-wait simulating slow evidence capture); pinning
  // this deadline only after that call returns would silently extend this
  // round's own real-time budget by however long that first call happened
  // to take, exactly the "treat an external callback's own latency as part
  // of the deadline" gap this fix closes.
  const realDeadlineAtMs = Date.now() + timeoutMs;
  const startedAtMs = now();
  const deadlineAtMs = startedAtMs + timeoutMs;
  // The backstop timer below must fire at `realDeadlineAtMs`, not
  // `timeoutMs` from *this* instant — see the round-9 F3 fix. `now()` just
  // above is itself an external, untrusted call that can burn an arbitrary
  // amount of genuine wall-clock time before returning (the same busy-wait
  // the round-8 F3 fix already accounts for when pinning `realDeadlineAtMs`
  // itself); arming a fresh full-`timeoutMs` timer *after* that call
  // returns would let the backstop fire that same stolen duration late,
  // silently re-opening the exact "treat the buffer as a success window"
  // gap the round-6 F3 fix closed. If `now()` alone already consumed the
  // entire budget, there is nothing left to bound a poll with: report
  // `timedOut` immediately rather than ever invoking `probe()`.
  const backstopDelayMs = Math.max(realDeadlineAtMs - Date.now(), 0);
  if (backstopDelayMs === 0) {
    return { outcome: "timedOut", waitedMs: timeoutMs };
  }
  const abort = { fired: false, signal: null };
  let resolveAbortSignal;
  abort.signal = new Promise((resolve) => {
    resolveAbortSignal = resolve;
  });
  let backstopTimer;
  const backstop = new Promise((resolve) => {
    backstopTimer = setTimeout(() => {
      abort.fired = true;
      resolveAbortSignal();
      resolve({ outcome: "timedOut" });
    }, backstopDelayMs);
  });
  try {
    const result = await Promise.race([
      pollForObserved(
        entry,
        deadlineAtMs,
        realDeadlineAtMs,
        pollIntervalMs,
        probe,
        abort,
      ),
      backstop,
    ]);
    if (result.outcome === "timedOut") {
      return { outcome: "timedOut", waitedMs: timeoutMs };
    }
    // `deadlineAtMs` travels back with every result — see the round-4 F3
    // fix: `startRuntime` re-validates cancellation, exit and the deadline
    // itself at the very last synchronous instant before ever committing
    // "ready" (the latest point that can possibly matter, since nothing
    // async happens between that re-check and the commit); doing the same
    // re-check here instead would only read a snapshot that is itself
    // already one `await` stale by the time it reaches that commit.
    //
    // `realDeadlineAtMs` travels back alongside it — see the round-7 F3
    // fix. This function's own real backstop timer (above) is cleared the
    // moment this function returns, but `startRuntime`'s own last-point
    // re-check still runs *after* that: `checkPreStart` (reading fields off
    // a caller-supplied evidence object) and the injected driver's own
    // `now()` can both burn an arbitrary amount of genuine wall-clock time
    // synchronously without this function's real timer ever firing again to
    // catch it, and a driver whose injected clock never advances (or is
    // simply wrong) would hide that overrun from the `deadlineAtMs`-based
    // check alone. Handing the real deadline back lets that final re-check
    // bound itself against `Date.now()` too, not just the driver's own
    // (untrusted) clock.
    const waitedMs = Math.min(now() - startedAtMs, timeoutMs);
    return { ...result, waitedMs, deadlineAtMs, realDeadlineAtMs };
  } finally {
    clearTimeout(backstopTimer);
  }
}

function safeKill(child, signal) {
  try {
    child.kill(signal);
  } catch {
    // Treat as already gone; the exit observation (or the escalation below)
    // is what actually settles this, not the kill() call's own outcome.
  }
}

// Terminates one already-spawned process exactly once: SIGTERM, a bounded
// grace wait, SIGKILL if it has not exited by then, and a second bounded
// wait up to this round's overall stop deadline. Only a real "exit" event
// ever counts as confirmed termination (see the F2 fix: a mere "error" event
// — e.g. a `kill()` call that itself failed — is never accepted as proof the
// process is gone, and never causes a second signal to be skipped on that
// basis alone). Never sends a second signal once `entry.exitInfo` is already
// recorded — including when it was recorded before `terminate` was ever
// called. Every wait here is a real, driver-independent timer (`delay`),
// never the injected `driver.sleep`, bounded in total by one shared
// `backstop` covering the whole function at `stopTimeoutMs` — so a hung or
// broken driver clock can never make this round's own cleanup hang, and an
// exit confirmed early never leaves a dangling timer resource behind.
//
// `realDeadlineAtMs` is the caller's — see the round-9 F3 fix. `release()`
// (this function's only caller) computes it synchronously, the instant
// `cancelRuntime`/`stopRuntime` first calls `release()`, *before* that
// function's own `await entry.spawnOutcome`. Computing it fresh in here
// instead (as a prior round did) would only start the stop-deadline clock
// once this function actually runs — arbitrarily later than the caller's
// own request, by however long `spawn()`/the readiness probe/the caller's
// own busy-wait between requesting release and this function finally
// starting took. `child.kill()` is itself an external, untrusted call this
// function cannot bound from the outside; one that itself blocks
// synchronously for longer than the time remaining to this deadline before
// ever returning must not let that already-elapsed time go unaccounted for
// simply because every wait below would otherwise start counting a fresh
// `graceMs`/remaining-ms duration only once this function resumes from that
// call. Both the grace and kill waits below are sized against *remaining*
// time to this one fixed deadline, not fresh fixed durations, and a
// confirmed exit observed only after that deadline has already passed is
// never read back as success — it still stops the process from being
// re-signalled or left unmanaged, but is reported `confirmed: false`,
// exactly like a real timeout. See runtime.md's own "If the process does
// not confirm its exit within this round's `stopTimeoutMs`... never a false
// `cancelled`/`stopped`" invariant.
//
// `exitedBeforeRelease` (round-11 F3(b) fix) is `release()`'s own
// synchronous snapshot of whether `entry.exitInfo` was *already* recorded
// the instant this round's stop/cancel was first requested — before this
// function, or anything it awaits, ever ran. Only that case is unconditional
// confirmation: the process was already known gone before anyone asked it to
// stop, so there is nothing to bound against a deadline. A prior round's own
// version of this function's very first line instead treated *any*
// already-set `entry.exitInfo` the same way, including one set only *after*
// `release()` was called (e.g. a natural exit racing this round's own grace
// wait, observed via an "exit" event that fires before `terminate()`'s own
// continuation ever gets to run) — silently exempting that exit from
// `stopTimeoutMs` entirely, even once real time had already run well past
// the deadline by the time this function finally read `entry.exitInfo` back.
// Routing that case through the same `withinDeadline` check every other
// branch below already uses closes that gap without weakening the
// already-exited-before-release case this early return exists for.
async function terminate(entry, realDeadlineAtMs, exitedBeforeRelease) {
  // A confirmed-but-late exit is reported as a timeout, never backfilled
  // into success (`confirmed: false`) — but `exitInfo` travels with it
  // regardless: the process genuinely *is* gone, this module knows it, and
  // `release()` below still treats that knowledge as grounds to finish its
  // own cleanup (detach tracking, drop `entry.process`) immediately, rather
  // than flagging it `lateCleanupPending` for an `onExit` that already fired
  // and will never fire again. See the round-8 F3 fix.
  const withinDeadline = (result) =>
    Date.now() <= realDeadlineAtMs
      ? result
      : { confirmed: false, exitInfo: result.exitInfo };

  if (entry.exitInfo) {
    return exitedBeforeRelease
      ? { confirmed: true, exitInfo: entry.exitInfo }
      : withinDeadline({ confirmed: true, exitInfo: entry.exitInfo });
  }
  const child = entry.process;
  const exited = waitForExit(entry);
  const stopTimeoutMs = entry.stopTimeoutMs;
  const graceMs = Math.min(entry.stopGraceMs, stopTimeoutMs);

  let backstopTimer;
  const backstop = new Promise((resolve) => {
    backstopTimer = setTimeout(
      () => resolve({ settled: false }),
      Math.max(realDeadlineAtMs - Date.now(), 0) + BACKSTOP_HEADROOM_MS,
    );
  });

  try {
    safeKill(child, "SIGTERM");

    const graceDelay = delay(
      Math.min(graceMs, Math.max(realDeadlineAtMs - Date.now(), 0)),
    );
    const afterTerm = await Promise.race([
      exited.then((exitInfo) => ({ settled: true, exitInfo })),
      graceDelay.then(() => ({ settled: false })),
      backstop,
    ]);
    graceDelay.cancel();
    if (afterTerm.settled) {
      return withinDeadline({
        confirmed: true,
        exitInfo: afterTerm.exitInfo,
      });
    }

    if (!entry.exitInfo) safeKill(child, "SIGKILL");
    // `safeKill`'s own `child.kill()` call may itself synchronously emit
    // "exit" (see `attachExitTracking`'s `onExit`, which writes
    // `entry.exitInfo` synchronously from that event) — most visibly from an
    // injected test double, but nothing here assumes a real OS process
    // could not do the same. When that already happened, the `Promise.race`
    // below is not safe to reach: `backstop` is this same shared promise
    // from the SIGTERM race above, and once real time has already run past
    // `realDeadlineAtMs` (the only way this line is even reached with
    // `afterTerm.settled` false) that `backstop` is *already resolved* —
    // long before the brand-new `exited.then(...)` below even exists. A
    // `Promise.race` between an already-settled promise and a newly
    // -attached `.then()` on another already-settled promise always
    // resolves from whichever was settled (and had `.then()` called on it)
    // first, which here is the already-resolved `backstop`, not the
    // just-created `exited.then(...)` — so the race below would report
    // `{ confirmed: false }` and silently drop the `exitInfo` this module
    // already has in hand. Returning it directly here, through the same
    // `withinDeadline` every other branch uses, keeps the "late exit is
    // reported as a timeout but still carries `exitInfo`" invariant intact
    // instead of losing it to this ordering race.
    if (entry.exitInfo) {
      return withinDeadline({ confirmed: true, exitInfo: entry.exitInfo });
    }

    const killDelay = delay(Math.max(realDeadlineAtMs - Date.now(), 0));
    const afterKill = await Promise.race([
      exited.then((exitInfo) => ({ settled: true, exitInfo })),
      killDelay.then(() => ({ settled: false })),
      backstop,
    ]);
    killDelay.cancel();
    if (afterKill.settled) {
      return withinDeadline({ confirmed: true, exitInfo: afterKill.exitInfo });
    }
    // Same ordering hazard as above can still surface here even though the
    // immediate post-`safeKill` check just missed it (e.g. the exit arrived
    // a tick later, still before `afterKill` settled): never discard
    // `entry.exitInfo` once it exists, even while reporting the bounded
    // timeout this attempt actually observed.
    return entry.exitInfo
      ? { confirmed: false, exitInfo: entry.exitInfo }
      : { confirmed: false };
  } finally {
    clearTimeout(backstopTimer);
  }
}

// Releases the one process resource this entry owns. The result promise
// (and its resolver) is registered on `entry.releasePromise` synchronously,
// *before* any code here calls anything that could reenter this module (in
// particular before ever awaiting `entry.spawnOutcome`, and transitively
// before `terminate()`'s own `safeKill`) — see the F5 fix. Without this
// ordering, a driver that synchronously calls back into `cancelRuntime`/
// `stopRuntime` for the same namespace from inside `spawn()` or `kill()`
// could run this function's own body twice before either invocation had
// published its memo, double-signalling the process and leaving two
// disagreeing result objects. Awaiting `entry.spawnOutcome` (resolved by
// `startRuntime` once it has either taken ownership of a process or
// determined it never will) rather than reading `entry.process` directly is
// what closes the companion half of that same race: a release requested
// while `startRuntime` is still inside `driver.spawn()` now waits for that
// call to actually finish instead of concluding "nothing to release" from a
// process field that simply hasn't been assigned yet.
//
// `realDeadlineAtMs` is computed here, synchronously, on this function's
// first call for this entry — before the `entry.releasePromise` memo is
// even created — and handed to `terminate()` below rather than letting
// that function compute its own fresh deadline once it finally runs. See
// the round-9 F3 fix: `cancelRuntime`/`stopRuntime` both call `release()`
// as their very first async step, so this is the earliest point this
// round's own stop-deadline clock can start; computing it instead inside
// `terminate()` — reached only after `await entry.spawnOutcome` below,
// itself possibly still waiting on a slow `driver.spawn()`/pre-start probe
// — would silently grant extra, unaccounted-for real time to whatever
// caused that wait, the same "treat an external call's own latency as free
// time" gap the round-8 F3 fix already closed for `boundedWait`.
//
// `exitedBeforeRelease` (round-11 F3(b) fix) is captured in this same
// synchronous instant, for the same reason: whether `entry.exitInfo` was
// already recorded *before* this stop/cancel was ever requested is a fact
// about this exact moment, not about whenever `terminate()` eventually gets
// around to running — which may be arbitrarily later, after `await
// entry.spawnOutcome` below, and after whatever natural exit or grace-wait
// racing happens in between.
function release(entry) {
  if (entry.releasePromise) return entry.releasePromise;
  const realDeadlineAtMs = Date.now() + entry.stopTimeoutMs;
  const exitedBeforeRelease = Boolean(entry.exitInfo);
  let resolveRelease;
  entry.releasePromise = new Promise((resolve) => {
    resolveRelease = resolve;
  });
  (async () => {
    try {
      // `entry.spawnOutcome` resolves to `{ child }`, never to a bare
      // `child` — see the round-4 F5 fix: a driver handle that is itself
      // (or that wraps) a thenable (e.g. `child.then = (resolve) =>
      // child.once("exit", resolve)`) would otherwise make the promise
      // chase that thenable instead of simply carrying the value, so this
      // resolution would stay pending until the very exit this module is
      // trying to cause — a deadlock. Wrapping in a plain object with no
      // `then` of its own is never treated as a thenable.
      const { child } = await entry.spawnOutcome;
      // Drop this entry's own reference to the resolved spawn outcome once
      // consumed: the registry keeps every entry forever (by design, to
      // enforce namespace single-use), and a settled promise's own
      // internal result keeps whatever value it carried reachable for as
      // long as the promise itself is reachable — retaining `{ child }`
      // here would keep every spawned process handle (and anything it
      // closes over) alive for the whole lifetime of this module instance.
      // Nothing else ever needs to read `entry.spawnOutcome` again: this
      // whole function only ever runs once per entry (memoized on
      // `entry.releasePromise`). See the round-5 F2 resource-leak fix.
      entry.spawnOutcome = null;
      if (!child) {
        resolveRelease({ confirmed: true });
        return;
      }
      const result = await terminate(
        entry,
        realDeadlineAtMs,
        exitedBeforeRelease,
      );
      // Only detach exit/error tracking, and drop this entry's own process
      // reference, once this module actually *knows* the process exited —
      // see the round-5 F2/F4 fix: doing either while that is still
      // genuinely unknown (stop_timeout/cancel_timeout with no `exitInfo`
      // at all) would both (a) permanently lose the ability to ever learn
      // of a real, later exit (so `releaseClaimedIdentity` — which reads
      // `entry.process` — could never run, leaking this pid's claim forever
      // even once the process genuinely does exit) and (b) remove the
      // "error" listener from a process this module still cannot prove is
      // gone, risking an uncaught exception from a later unsolicited
      // "error". This reads `result.exitInfo`, not `result.confirmed` — see
      // the round-8 F3 fix: a confirmed-but-past-deadline exit (`terminate`'s
      // own `withinDeadline`) reports `confirmed: false` (never backfilled
      // into a false `stopped`/`cancelled`) while still carrying `exitInfo`,
      // because this module *does* already know that process is gone; the
      // `onExit` listener that recorded it already ran once, synchronously,
      // before `terminate()` itself could even return, so no later `onExit`
      // will ever come along to finish this cleanup if this branch does not.
      // Reads `entry.exitInfo` too, not just `result.exitInfo` — see the
      // round-13 F2/F3 fix: even after the round-12 fix made `terminate()`
      // itself re-read `entry.exitInfo` immediately after its own
      // `safeKill(child, "SIGKILL")` call, the real "exit" can still arrive
      // in the gap between `terminate()`'s own `return` and this `await`
      // resuming here — an async function's return value reaches its
      // awaiter only after at least one more microtask hop. `onExit` (above)
      // can already have run by then, seen `lateCleanupPending` still false
      // (this line had not yet run), and skipped its own cleanup; relying on
      // `result.exitInfo` alone would then take the `else` branch below and
      // set `lateCleanupPending` only after the one `onExit` that could ever
      // have acted on it already fired, leaking the listeners and process
      // handle forever. No `await` separates this read from that `else`
      // branch's own assignment, so the two can never observe a torn state
      // regardless of how many microtask hops the exit took to arrive.
      if (result.exitInfo || entry.exitInfo) {
        entry.detachExitTracking?.();
        entry.detachExitTracking = null;
        entry.process = null;
      } else {
        // This attempt never confirmed the process gone — it may still be
        // alive, and this module must keep refusing to adopt/signal its
        // identity (see `releaseClaimedIdentity`'s own comment). But if it
        // *does* eventually exit later, on its own, nothing else will ever
        // run to detach this entry's listeners or drop its process
        // reference — flag that a later `onExit` must finish that cleanup
        // itself. See the round-6 F2 resource fix.
        entry.lateCleanupPending = true;
      }
      resolveRelease(result);
    } catch (error) {
      // A partial attach/detach failure (or anything else unexpected in
      // this block) must still conclude this shared promise with a
      // bounded, honest result — never leave every awaiter (including a
      // concurrent cancelRuntime/stopRuntime sharing this same memo)
      // pending forever, and never leak an unhandled rejection off this
      // detached IIFE. See the round-4 F2/F4 fix.
      resolveRelease({
        confirmed: false,
        reason: "release_error",
        detail: describeError(error),
      });
    }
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
    // Neither closure is ever read again once this entry has left
    // `starting` — see the round-8 F2 resource fix. `entry.now`/
    // `entry.sleep` are each read only via a local destructure taken at the
    // top of `boundedWait`/`pollForObserved` (immune to being nulled out
    // from under an already-in-flight call) or, for `entry.now`, in the
    // one synchronous re-check this module's own `startRuntime` makes
    // *before* this exact commit — never after it. Dropping them here
    // (not merely dropping `entry.process`) is what lets a `driver.now`/
    // `driver.sleep` closure that itself captures the spawned handle (e.g.
    // `driver.now = () => p.spawnTime ?? Date.now()`) stop keeping that
    // handle reachable through the registry's own permanent retention of
    // this entry, once this attempt's readiness wait has concluded.
    entry.now = null;
    entry.sleep = null;
    // Round-9 F2 resource fix: `entry.cancelSignal` is a permanent field on
    // this permanently-registered entry, created once per attempt and, for
    // any attempt that never actually gets cancelled, otherwise left pending
    // forever. Every `pollForObserved` call's own `cancelled` promise (and,
    // transitively, every `Promise.race` it ever raced against — including
    // the one that settled this very attempt's probe value or error) keeps
    // a reaction registered on it as long as it stays pending; since V8's
    // `Promise.race` implementation retains each input promise's own
    // settled result reachable through that still-pending reaction chain,
    // a `cancelSignal` that is never settled keeps every probe's resolved
    // evidence (or rejected error, including anything it closes over or
    // carries as `cause`) permanently reachable through it — regardless of
    // whether `entry.now`/`entry.sleep` themselves ever captured anything.
    // Settling it here, the instant this attempt leaves `starting`, lets
    // every one of those otherwise-eternal reactions finally resolve and
    // release whatever they were holding. `cancelRuntime` already guards
    // its own call with `entry.status !== "starting"` before ever reaching
    // this point again, so calling the resolver an extra time here is
    // always safe (resolving an already-resolved promise is a no-op); a
    // `cancelRuntime` call racing this exact commit resolves the exact same
    // promise either way.
    entry.resolveCancelSignal();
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
 * process handle that does not explicitly self-report (via `environment`/
 * `runNamespaceHash`/`candidateSha`, own-property or inherited) this exact
 * round's own authorized target — fail-closed: missing any one of the
 * three, a mismatch on any of them, or a throw while reading any of them is
 * rejected the same zero-signal way (`foreignAtSpawn`) — one whose shape
 * doesn't expose a stable `pid` identity, one this module has already been
 * shown before under any namespace regardless of what it currently
 * self-reports, or one whose `pid` (or JS object
 * identity) this module has already claimed under any namespace — a driver
 * that hands back a foreign, existing, foreign-round, or
 * differently-wrapped-but-aliased handle is rejected before any listener is
 * attached or any signal is ever sent to it.
 */
export async function startRuntime(request) {
  requestShape(request, "request");
  const { isolation, build, driver, readyTimeoutMs } = request;
  const stopTimeoutMs = request.stopTimeoutMs ?? readyTimeoutMs;
  const { environment, runNamespaceHash, candidateSha } = isolation;
  // A frozen snapshot, captured once, right after shape validation and
  // before `driver.spawn()` is ever called — never the live `isolation`
  // object itself. See the round-9 F1 fix on `foreignAtSpawn`: `spawn()` is
  // the caller's own closure and may hold this exact `isolation` object by
  // reference; comparing a spawned handle's self-report against this frozen
  // -by-construction copy, rather than against `isolation` read again after
  // `spawn()` has already run, is immune to anything that call does to the
  // object it closed over. `Object.freeze` (round-10 F1 fix) closes the
  // companion gap: this exact object is now also handed to `driver.spawn()`
  // itself (below) as its own authorized-target argument, so a driver is
  // never able to mutate the one value this round's own ownership check
  // compares every spawned handle's self-report against.
  const authorizedIdentity = Object.freeze({
    environment,
    runNamespaceHash,
    candidateSha,
  });

  if (registry.has(runNamespaceHash)) {
    return outcome("failed", {
      reason: "namespace_already_used",
      runNamespaceHash,
      candidateSha,
    });
  }

  let resolveCancelSignal;
  let resolveSpawnOutcome;
  const entry = {
    status: "starting",
    process: null,
    cancelRequested: false,
    cancelSignal: new Promise((resolve) => {
      resolveCancelSignal = resolve;
    }),
    // Resolves to `{ child }` once `driver.spawn()`'s handle has actually
    // been taken ownership of, or to `{ child: null }` once this attempt
    // has definitively concluded it will never own one (a thrown spawn, or
    // a handle rejected as reused/unidentifiable). `release()` awaits this
    // rather than reading `entry.process` synchronously — see its own
    // comment and the round-3 F5 fix. Always a plain wrapper object, never
    // the bare handle — see the round-4 F5 fix: resolving a promise
    // directly with a thenable handle makes the promise chase it instead of
    // just carrying it.
    spawnOutcome: new Promise((resolve) => {
      resolveSpawnOutcome = resolve;
    }),
    exitInfo: undefined,
    exitWaiters: [],
    terminalInfo: undefined,
    terminalWaiters: [],
    detachExitTracking: null,
    releasePromise: null,
    stopPromise: null,
    // `now`/`sleep`/`stopGraceMs`/`stopTimeoutMs` are backfilled onto this
    // same entry object immediately below, *after* it is registered — see
    // the round-7 F5 fix and its own comment at the `registry.set` call
    // just below for why this field population is split into two steps.
    now: undefined,
    sleep: undefined,
    stopGraceMs: undefined,
    stopTimeoutMs,
    candidateSha,
    result: null,
  };
  entry.resolveCancelSignal = resolveCancelSignal;
  // Claim the namespace before reading *any* further caller-controlled,
  // potentially side-effecting value — not just `build` (the round-6 F5
  // fix), but also `driver.now`/`driver.sleep`/`driver.pollIntervalMs`/
  // `driver.stopGraceMs` just below. See the round-7 F5 fix: those four
  // reads used to happen *before* this claim (to populate the entry object
  // literal in one step), leaving the exact same reentrancy gap the round-6
  // fix closed for `checkBuild` wide open for a getter on `driver.now` (or
  // any of its siblings) instead — a reentrant `startRuntime` call for this
  // same namespace, triggered as a side effect of merely *reading* one of
  // these, would still see the namespace as unclaimed, spawn its own
  // process, and register its own entry, which this (outer) call's own
  // later `registry.set` would then silently overwrite. Registering this
  // entry — still missing its clock/timing fields — first means any such
  // reentrant call is rejected by the `namespace_already_used` check above
  // before it ever spawns anything; the fields are backfilled onto this
  // exact (already-registered) object immediately after, which every other
  // reader of `entry.now`/`entry.sleep`/etc. only ever observes once this
  // synchronous function body has moved past this point anyway.
  registry.set(runNamespaceHash, entry);

  // Each of these four driver fields is already read once above, inside
  // `driverShape`'s own optional-field validation (`requestShape`, at the
  // top of this function) — a getter that returns a legitimate value on
  // that first read but throws on a *second* read of the same property
  // would otherwise escape here uncaught, straight out of `startRuntime`,
  // leaving `entry.spawnOutcome` forever unresolved. See the round-8
  // F2/F4 fix: guarded the same bounded way as every other post
  // -registration driver read in this function, so a throw here still
  // settles this entry and never leaves a later `release()` (via
  // `cancelRuntime`/`stopRuntime`) hanging on a `spawnOutcome` nothing will
  // ever resolve.
  let pollIntervalMs;
  try {
    entry.now = driver.now ?? defaultNow;
    entry.sleep = driver.sleep ?? defaultSleep;
    pollIntervalMs = driver.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    entry.stopGraceMs = driver.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  } catch (error) {
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "driver_error",
        detail: describeError(error),
        runNamespaceHash,
        candidateSha,
      }),
    );
  }

  let buildResult;
  try {
    buildResult = checkBuild(build, "request.build", runNamespaceHash);
  } catch (error) {
    // A throw escaping `checkBuild` itself (e.g. a throwing getter on one
    // of `build`'s fields, read *after* `checkBuild`'s own shape validation
    // already passed) must still settle this entry and resolve
    // `spawnOutcome` — see the round-7 F2/F4 fix: left uncaught here, this
    // would propagate out of `startRuntime` entirely while `spawnOutcome`
    // stays forever pending, hanging every later `release()` (via
    // `cancelRuntime`/`stopRuntime`) awaiting it.
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "build_check_error",
        detail: describeError(error),
        runNamespaceHash,
        candidateSha,
      }),
    );
  }
  if (buildResult.status !== "pass") {
    // Never attempted (or will never attempt) to spawn for this namespace —
    // see the round-7 F2/F4 fix: `spawnOutcome` must still resolve here,
    // not stay pending forever. Without this, a caller-supplied getter on
    // `build` that reentrantly calls `cancelRuntime`/`stopRuntime` for this
    // same namespace *before* returning its (rejected) value would hang
    // that reentrant call awaiting a `spawnOutcome` nothing would ever
    // resolve.
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "build_rejected",
        build: buildResult,
        runNamespaceHash,
        candidateSha,
      }),
    );
  }

  // A reentrant `cancelRuntime(runNamespaceHash)` call — triggered as a side
  // effect of merely reading one of the caller-controlled values already
  // read above (e.g. a getter on `build`'s own fields) — may have already
  // landed by this point, synchronously, before this function ever reaches
  // `driver.spawn()`. See the round-9 F3 fix: that reentrant call's own
  // `release()` is already awaiting `entry.spawnOutcome` above; spawning
  // anyway here would still hand this round a real process only to
  // immediately terminate it, `driver.spawn()` having been called (and a
  // signal sent) for an attempt this module already knows was cancelled
  // before it ever started. Checked last, right before the one call this
  // module can still avoid making at all — no earlier check in this
  // function can substitute for it, since cancellation can land at any
  // point up to this exact line.
  if (entry.cancelRequested) {
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("cancelled", { runNamespaceHash, candidateSha }),
    );
  }

  let child;
  try {
    // The frozen `authorizedIdentity` snapshot is handed to `driver.spawn()`
    // itself — see the round-10 F1 fix — so an authorized, well-behaved
    // driver has what it needs to mint a genuinely new handle attesting
    // *this* round's own target, rather than this module having to infer
    // that solely from whatever the returned handle chooses to self-report.
    child = driver.spawn(authorizedIdentity);
  } catch (error) {
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "spawn_failed",
        detail: describeError(error),
        runNamespaceHash,
        candidateSha,
      }),
    );
  }

  // Round-10 F1 fix: record that this module has now been shown this exact
  // object, independent of whatever this attempt goes on to decide about
  // it — `alreadyOffered` (read below, *after* the `foreignAtSpawn` check)
  // is what rejects a handle a different, earlier namespace's own
  // `driver.spawn()` already offered, no matter what it currently
  // self-reports. See `everOfferedProcesses`'s own comment for the
  // "existing instance" gap this closes. Membership is checked before this
  // exact call's own offering is recorded, so the very first namespace to
  // ever see a given object always reads `false` here and proceeds
  // normally through the checks below.
  const isObjectHandle = child !== null && typeof child === "object";
  const alreadyOffered = isObjectHandle && everOfferedProcesses.has(child);
  if (isObjectHandle) everOfferedProcesses.add(child);

  // F1 fix (round-8): this is the one and only point, for this attempt,
  // that ever judges whether `child` belongs to a different execution —
  // see `foreignAtSpawn`'s own comment for why this supersedes (and
  // replaces) every previous round's attempt to derive that same judgment
  // later, from `probePreStart`'s own evidence. Checked before
  // `claimedProcessIdentity`, before any listener is ever attached, and
  // before `probePreStart` is ever called even once — no cancellation,
  // timeout, or probe-evidence race that happens *after* this point can
  // ever still cause a signal to reach a handle this check has already
  // rejected, because none of that code ever runs for this attempt at all.
  if (foreignAtSpawn(child, authorizedIdentity)) {
    // Round-9 F2 fix: do not unconditionally guard here — `child` may be
    // the *exact same* object another, still-live namespace already owns
    // (a driver handing back one round's already-claimed handle to a
    // second round, which this self-report check also happens to catch).
    // That true owner already has its own permanent, real "error" listener
    // on this object (see `attachExitTracking`); attaching this module's
    // best-effort guard listener on top of it — exactly the mistake the
    // round-5/6 fix already corrected for the `process_handle_reused`
    // rejection path below, left unfixed here — stacks a second, permanent
    // listener on an object its true owner's own `stopRuntime`/`cancelRuntime`
    // cleanup will never know to remove, leaking it forever even after the
    // true owner's own listener is cleanly detached on release.
    if (!claimedProcesses.has(child)) {
      guardAgainstUnlistenedError(child);
    }
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "process_authorization_mismatch",
        runNamespaceHash,
        candidateSha,
      }),
    );
  }

  // Round-10 F1 fix: `foreignAtSpawn` just above only ever rejects a
  // self-report that *disagrees* with this round's own authorized target —
  // it has nothing to say about a handle whose self-report now happens to
  // *agree*, even though a different, earlier namespace's own `spawn()`
  // already offered this exact object (and was rejected, there, for
  // disagreeing with *that* namespace's own target instead). `alreadyOffered`
  // (computed immediately after `driver.spawn()` returned, above) is what
  // closes that gap: an object this module has already been shown once,
  // under any namespace, is never adopted by a later one just because its
  // self-report — mutable, and never proof of which execution actually
  // spawned it — currently matches. Still zero probe, zero signal; the
  // guard-skip condition mirrors the identical one in the
  // `activelyOwnedElsewhere` branch below, for the same reason (this
  // object's true owner, if any, already has its own real listener).
  if (alreadyOffered) {
    if (!claimedProcesses.has(child)) {
      guardAgainstUnlistenedError(child);
    }
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "process_handle_reused",
        runNamespaceHash,
        candidateSha,
      }),
    );
  }

  const processId = claimedProcessIdentity(child);
  if (processId === undefined) {
    // No verifiable, stable identity at all — refuse to adopt or signal it;
    // this module never guesses at ownership of an unidentifiable handle.
    guardAgainstUnlistenedError(child);
    resolveSpawnOutcome({ child: null });
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "process_identity_missing",
        runNamespaceHash,
        candidateSha,
      }),
    );
  }

  // These are deliberately two separate checks, never collapsed into one
  // "activelyOwnedElsewhere" boolean — see the round-6 F2 resource fix.
  // `claimedProcesses.has(child)` means *this exact JS object* already has
  // a real listener from its true owner permanently attached to it.
  // `claimedProcessIds.has(processId)` only means *some* handle reporting
  // this `pid` is actively owned — a driver that hands back a *different*
  // wrapper object aliasing that same `pid` is still a distinct
  // EventEmitter with zero listeners of its own; Node's listeners are
  // per-object; attaching one to the true owner's object does nothing for
  // this one.
  const sameObjectActivelyOwned = claimedProcesses.has(child);
  const activelyOwnedElsewhere =
    sameObjectActivelyOwned || claimedProcessIds.has(processId);
  if (activelyOwnedElsewhere || everAdoptedProcesses.has(child)) {
    // An existing, foreign-round, replayed, or otherwise reused identity —
    // whether via the exact same handle object (currently owned elsewhere,
    // or a stale replay of one this module already released) or a
    // different wrapper reporting the same `pid`. This round never had its
    // own process — nothing to release, and no signal is ever sent to a
    // handle whose ownership was never confirmed as this round's.
    if (!sameObjectActivelyOwned) {
      // This exact object has never had a listener of its own attached —
      // either it is a different, pid-aliasing wrapper around an actively
      // -owned identity (the true owner's listener lives on a *different*
      // object and protects nothing here), or it is a replayed,
      // already-released handle whose true owner already detached its own
      // listeners on confirmed release. Either way, guard against an
      // unsolicited later "error" crashing the process; `guardAgainstUnlistenedError`
      // is itself idempotent per-object, so this never stacks a second
      // listener on a handle already guarded. See the round-5 and
      // round-6 F2 fixes.
      guardAgainstUnlistenedError(child);
    }
    resolveSpawnOutcome({ child: null });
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
  claimedProcessIds.add(processId);
  everAdoptedProcesses.add(child);
  entry.process = child;
  entry.processId = processId;
  const trackingOk = attachExitTracking(entry, child);
  resolveSpawnOutcome({ child });

  if (!trackingOk) {
    // Necessary monitoring (confirmed-exit and/or error observation) could
    // not be established for this handle — this module can never safely
    // report "ready" for a process it cannot reliably watch going forward.
    // Still attempt a best-effort, bounded cleanup signal. See the
    // round-5 F2/F4 fix.
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "process_monitoring_unavailable",
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

  const probe = async () => driver.probePreStart(child);
  let wait;
  try {
    wait = await boundedWait(entry, readyTimeoutMs, pollIntervalMs, probe);
  } catch (error) {
    // Any driver exception that escaped the probe-specific handling above —
    // in particular a thrown `now()` or a rejecting `sleep()` — must still
    // settle this entry exactly once and release whatever was spawned,
    // rather than leaving it stuck `starting` forever. See the F4 fix.
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "driver_error",
        detail: describeError(error),
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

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
        detail: describeError(wait.error),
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

  // `wait.outcome === "observed"` here reflects a decision `boundedWait`
  // made some number of microtask ticks ago; nothing async happens between
  // this check and the `settleStarting` commit a few lines below, so this
  // is the very last point that can possibly matter — re-checking any
  // earlier (e.g. inside `boundedWait` itself) would only read a snapshot
  // that is itself already stale by the time it gets here. A cancellation,
  // a real exit, or the deadline itself landing in the gap between
  // `pollForObserved`'s own internal decision and this line must never
  // still read back as a success. See the round-4 F3 fix.
  //
  // The round-4 fix itself had a gap here (see the round-5 F3/F4 fix): it
  // called the injected driver's `now()` *before* re-checking
  // `cancelRequested`/`terminalInfo`, both uncaught (a throw here escaped
  // `startRuntime` entirely) and unordered (a reentrant side effect of that
  // very `now()` call — e.g. a driver whose `now()` itself synchronously
  // calls back into `cancelRuntime`, or emits a real "exit" — set
  // `cancelRequested`/`terminalInfo` only *after* those had already been
  // checked with their stale, still-false values, so the reentrant signal
  // was never seen again before the "ready" commit below). Calling `now()`
  // first, inside its own `try`/`catch`, and only then — in a callback-free
  // synchronous block that makes no further driver calls — checking
  // `cancelRequested`, `terminalInfo`, and the deadline it already read, is
  // what makes this genuinely the last point that can matter: every driver
  // call this function will ever make before the commit has already
  // happened by the time these checks run.
  //
  // `checkPreStart` is called *before* that synchronous re-check block, not
  // after — see the round-6 F3/F4 fix. `checkPreStart` reads fields off
  // `wait.observed`, a caller-supplied evidence object; a property getter
  // on one of those fields could, as a side effect of merely being *read*,
  // synchronously emit this round's own "exit", or reentrantly call
  // `cancelRuntime` for this exact namespace (which itself synchronously
  // sets `entry.cancelRequested` before its own first `await`), or simply
  // throw. The round-4/round-5 fix's own re-check already runs *before*
  // this call, so none of that would ever be seen: `entry.terminalInfo`/
  // `entry.cancelRequested` would still read back their stale, pre-read
  // values, and the "ready" commit below would go ahead regardless —
  // despite a termination signal having already been sent as a side effect
  // of a reentrant cancel in the meantime. Calling `checkPreStart` first,
  // and running the re-check (and the final commit) only after every
  // external read this attempt will ever perform has already happened, is
  // what makes the re-check genuinely final. A throw from `checkPreStart`
  // itself (e.g. a throwing getter) is handled the same bounded way as any
  // other driver-adjacent failure here: released, settled, never left
  // `starting` forever.
  let preStartResult;
  try {
    preStartResult = checkPreStart(
      wait.observed,
      "request.preStart",
      runNamespaceHash,
    );
  } catch (error) {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "driver_error",
        detail: describeError(error),
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

  // F1 fix (round-8): no evidence-based ownership re-check happens here at
  // all any more. Whether `child` belongs to this round was already decided
  // exactly once, at spawn time (see `foreignAtSpawn`, called immediately
  // after `driver.spawn()` returned, long before this point) — a prior
  // round's fix tried to re-derive that same judgment here instead, from
  // `preStartResult`/`wait.observed`'s own `runNamespaceHash` field, but
  // that is this round's readiness judgment of a process it has *already*
  // confirmed owning, not a second opinion on ownership itself; re-reading
  // it here (outside this function's own driver-error handling, and after
  // cancel/exit/deadline branches had already had a chance to signal this
  // handle on other grounds) is exactly the "重讀證據判定歸屬" pattern the
  // round-8 review asked to have removed. A rejected pre-start evidence
  // object — whatever namespace it claims — now always falls through to the
  // ordinary bounded release/signal below, same as any other `fail` verdict.
  let deadlinePassed;
  try {
    // F3 fix: re-check against a genuine, driver-independent wall-clock
    // deadline too, not only the injected `now()` — see `boundedWait`'s own
    // comment on `realDeadlineAtMs` for why this function's post-wait work
    // (`checkPreStart` above, and this very `now()` call) can still burn
    // real time this module's own real backstop timer no longer bounds once
    // `boundedWait` has already returned and cleared it.
    deadlinePassed =
      entry.now() > wait.deadlineAtMs || Date.now() > wait.realDeadlineAtMs;
  } catch (error) {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "driver_error",
        detail: describeError(error),
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }
  if (entry.cancelRequested) {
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
  if (entry.terminalInfo) {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "process_exited_before_ready",
        detail: entry.terminalInfo,
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }
  if (deadlinePassed) {
    const released = await release(entry);
    return settleStarting(
      entry,
      outcome("failed", {
        reason: "ready_timeout",
        waitedMs: readyTimeoutMs,
        timeoutMs: readyTimeoutMs,
        runNamespaceHash,
        candidateSha,
        cleanupConfirmed: released.confirmed,
      }),
    );
  }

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
 * exactly once. The result promise (and its resolver) is registered on
 * `entry.stopPromise` synchronously, before `release()`/`terminate()` is
 * ever invoked — exactly the same ordering `release()` itself uses, and for
 * the same reason (see the F5 fix): a duplicate `stopRuntime` call issued
 * back-to-back without awaiting between them, or one a driver's own `kill()`
 * implementation calls synchronously/reentrantly on the same namespace, must
 * see the memo already published and return that exact same promise, never
 * independently recompute (and re-signal) its own outcome. A namespace this
 * module never registered, or one still mid-start, is rejected without any
 * attempt to resolve it to a process. If the process does not confirm its
 * exit within this round's stop deadline, the result is `failed`/
 * `stop_timeout` rather than a false `stopped`.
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
  let resolveStop;
  entry.stopPromise = new Promise((resolve) => {
    resolveStop = resolve;
  });
  (async () => {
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
    resolveStop(result);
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
