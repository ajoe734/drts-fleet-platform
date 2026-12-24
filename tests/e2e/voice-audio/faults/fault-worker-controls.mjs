import { FaultExecutionCancelled } from "./fault-execution.mjs";

// The control functions of worker_restart, for createFaultBoundaries. They own
// the Worker process from here on. See the README for the interface.

const hasExited = ({ child }) =>
  child.exitCode !== null || child.signalCode !== null;

/**
 * @param clock The same clock as createFaultBoundaries.
 * @param hashId `(domain, id)`: createCorrelationHasher(runKey).
 * @param worker The ChildProcess of the Worker that serves the call now.
 * @param startWorker `()` starts the next Worker with the same configuration
 *   and returns its ChildProcess at once, not a promise of it.
 * @param workerReady `(child, { signal })` resolves to true once that very
 *   process can serve calls, and stops looking when the signal aborts.
 * @param stopTimeoutMs How long a Worker may take to end after SIGTERM.
 */
export function createWorkerFaultControls({
  clock,
  hashId,
  worker,
  startWorker,
  workerReady,
  stopTimeoutMs,
} = {}) {
  for (const [name, value] of Object.entries({
    "clock.now": clock?.now,
    "clock.at": clock?.at,
    hashId,
    startWorker,
    workerReady,
  }))
    if (typeof value !== "function")
      throw new TypeError(`invalid_worker_control_option:${name}`);
  if (!Number.isSafeInteger(worker?.pid))
    throw new TypeError("invalid_worker_control_option:worker");
  if (!Number.isSafeInteger(stopTimeoutMs) || stopTimeoutMs <= 0)
    throw new TypeError("invalid_worker_control_option:stopTimeoutMs");

  let current = track(worker);
  let readiness; // Of the restart that is going on.

  function track(child) {
    const exit = Promise.withResolvers();
    child.once("exit", () => exit.resolve(clock.now()));
    return {
      child,
      workerIdHash: hashId("worker", String(child.pid)),
      exitedAtMs: exit.promise,
    };
  }

  /** Rejects when the injection ends before `work` has settled. */
  async function during(signal, work) {
    const ended = Promise.withResolvers();
    const end = () => ended.reject(new Error("injection_ended"));
    signal.addEventListener("abort", end, { once: true });
    if (signal.aborted) end();
    try {
      return await Promise.race([ended.promise, work]);
    } finally {
      signal.removeEventListener("abort", end);
    }
  }

  async function kill(tracked) {
    if (!hasExited(tracked)) tracked.child.kill("SIGKILL");
    await tracked.exitedAtMs;
  }

  function launch() {
    try {
      const child = startWorker();
      // Without a listener, a failed launch would end this process.
      child.on("error", () => {});
      if (!Number.isSafeInteger(child.pid)) throw new Error("no_process");
      return track(child);
    } catch {
      // The error can quote the command line or the environment.
      throw new Error("worker_start_failed");
    }
  }

  return Object.freeze({
    /** The Worker that was started last, for the caller's own cleanup. */
    current() {
      const { child, workerIdHash } = current;
      return { child, workerIdHash };
    },

    worker_restart: Object.freeze({
      async stop(_trigger, { workerIdHash, signal }) {
        const old = current;
        if (
          old.workerIdHash !== workerIdHash ||
          hasExited(old) ||
          old.stopping ||
          signal.aborted
        )
          throw new FaultExecutionCancelled("worker_not_running");
        old.stopping = true;
        const late = Promise.withResolvers();
        const disarm = clock.at(clock.now() + stopTimeoutMs, () =>
          late.reject(new Error("worker_stop_timeout")),
        );
        old.child.kill("SIGTERM");
        try {
          await during(signal, Promise.race([old.exitedAtMs, late.promise]));
        } catch (error) {
          await kill(old);
          throw error;
        } finally {
          disarm();
        }
      },

      async exited(_trigger, { signal }) {
        const { workerIdHash, exitedAtMs } = current;
        return { workerIdHash, atMs: await during(signal, exitedAtMs) };
      },

      async start({ recoveryDeadlineMs }, { signal }) {
        const old = current;
        if (!hasExited(old)) throw new Error("old_worker_running");
        if (signal.aborted) throw new Error("injection_ended");
        const next = launch();
        current = next;
        const checking = new AbortController();
        try {
          const isReady = await during(
            signal,
            Promise.race([
              workerReady(next.child, { signal: checking.signal }),
              next.exitedAtMs, // Never true.
            ]),
          );
          const atMs = clock.now();
          const { workerIdHash } = next;
          if (
            isReady !== true ||
            hasExited(next) ||
            workerIdHash === old.workerIdHash ||
            atMs >= recoveryDeadlineMs
          )
            throw new Error("not_ready");
          readiness?.resolve({ workerIdHash, atMs });
        } catch {
          await kill(next);
          throw new Error("worker_not_ready");
        } finally {
          checking.abort();
        }
      },

      async ready(_trigger, { signal }) {
        readiness = Promise.withResolvers();
        return during(signal, readiness.promise);
      },
    }),
  });
}
