import {
  FaultExecutionCancelled,
  FaultExecutionUnknown,
} from "./fault-execution.mjs";
import { FAULT_KINDS } from "./fault-policy.mjs";

// Turns the harness's control functions into the `boundaries` of executeFault.
// Nothing here opens a connection, sends a request or retries. See the README
// for what each control function has to do and to observe.

const playback = ["play", "started"];
const impairment = ["apply", "affected", "remove"];
const required = {
  hangup: ["hangup", "ended"],
  barge_in: playback,
  echo: playback,
  rtp_loss: impairment,
  rtp_jitter: impairment,
  rtp_reorder: impairment,
  provider_disconnect: ["close", "closed"],
  api_timeout: ["hold", "expired"],
  worker_restart: ["stop", "exited", "start", "ready"],
};

const callPins = ["callIdHash", "sessionIdHash", "generation"];

const nat = (value) => Number.isSafeInteger(value) && value >= 0;
const digest = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const pick = (source, names) =>
  Object.fromEntries(names.map((name) => [name, source[name]]));
const matches = (expected, actual) =>
  Object.entries(expected).every(([name, value]) => actual?.[name] === value);

// Nothing was done, and that is certain. Any other error may follow an
// injection that did happen.
class NotExecuted extends Error {}

function assertControls(controls, clock) {
  const missing = ["now", "at"]
    .filter((name) => typeof clock?.[name] !== "function")
    .map((name) => `clock.${name}`);
  if (typeof controls?.connection !== "function") missing.push("connection");
  for (const kind of FAULT_KINDS) {
    for (const name of required[kind])
      if (typeof controls?.[kind]?.[name] !== "function")
        missing.push(`${kind}.${name}`);
    if (
      required[kind] === playback &&
      !digest(controls?.[kind]?.media?.transcoded_sha256)
    )
      missing.push(`${kind}.media`);
  }
  if (missing.length)
    throw new TypeError(`missing_fault_controls:${missing.join(",")}`);
}

// Each injection returns the observed effect as fields that are safe to keep.
const injections = {
  hangup: ({ trigger, control, confirm }) =>
    confirm(control.hangup, control.ended, pick(trigger, ["callIdHash"])),
  barge_in: play,
  echo: play,
  rtp_loss: impair,
  rtp_jitter: impair,
  rtp_reorder: impair,
  provider_disconnect: ({ trigger, control, confirm }) =>
    confirm(
      control.close,
      control.closed,
      pick(trigger, [...callPins, "connectionIdHash"]),
    ),
  api_timeout({ trigger, control, confirm }) {
    if (trigger.replyPending !== true)
      throw new NotExecuted("reply_already_sent");
    return confirm(control.hold, control.expired, {
      ...pick(trigger, callPins),
      ...pick(trigger, ["toolCallIdHash", "operationRef", "receiptId"]),
      heldReplies: 1,
    });
  },
  worker_restart: restart,
};

function play({ trigger, control, confirm }) {
  const { media } = control;
  return confirm(
    (target, context) => control.play(target, { ...context, media }),
    control.started,
    { callIdHash: trigger.callIdHash, sha256: media.transcoded_sha256 },
  );
}

// An impairment outlives every wait, so remove it however the attempt ended.
async function impair({ trigger, control, claimId, before, confirm }) {
  let answer;
  let answered = false;
  const apply = (target, context) => {
    answer = (async () => control.apply(target, context))().finally(() => {
      answered = true;
    });
    return answer;
  };
  const remove = async () => {
    if ((await control.remove(trigger, { claimId })) !== true)
      throw new Error("not_removed");
  };
  let affectedPackets;
  try {
    const { atMs } = await confirm(
      apply,
      control.affected,
      pick(trigger, ["callIdHash", "kind", "direction", "channelIdHash"]),
      (effect) => {
        affectedPackets = effect.affectedPackets;
        return nat(affectedPackets) && affectedPackets > 0;
      },
    );
    return { atMs, affectedPackets };
  } finally {
    if (answer) {
      // An apply that is still running can take effect after this removal.
      if (!answered) answer.then(remove, remove).catch(() => {});
      await before(trigger.cleanupDeadlineMs, remove);
    }
  }
}

async function restart({ control, connection, confirm }) {
  const { workerIdHash } = connection;
  if (!digest(workerIdHash)) throw new NotExecuted("worker_unidentified");
  const stopped = await confirm(
    (target, context) => control.stop(target, { ...context, workerIdHash }),
    control.exited,
    { workerIdHash },
  );
  let readyWorkerIdHash;
  let ready;
  try {
    ready = await confirm(control.start, control.ready, {}, (effect) => {
      readyWorkerIdHash = effect.workerIdHash;
      return digest(readyWorkerIdHash) && readyWorkerIdHash !== workerIdHash;
    });
  } catch {
    // The old worker is already gone. This can no longer be "not executed".
    throw new Error("worker_not_ready");
  }
  return {
    atMs: stopped.atMs,
    stoppedWorkerIdHash: workerIdHash,
    readyAtMs: ready.atMs,
    readyWorkerIdHash,
  };
}

/**
 * @param controls The functions listed in the README, for all nine kinds.
 * @param clock `now()` and `at(deadlineMs, wake)` as in createRunClock. The
 *   schedule, executeFault and every observation must use the same clock.
 */
export function createFaultBoundaries({ controls, clock } = {}) {
  assertControls(controls, clock);

  // Arms the deadline before starting, so a broken clock starts nothing.
  async function before(deadlineMs, start) {
    const late = Promise.withResolvers();
    const disarm = clock.at(deadlineMs, () =>
      late.reject(new Error("deadline")),
    );
    try {
      return await Promise.race([start(), late.promise]);
    } finally {
      disarm();
    }
  }

  // Synchronous, so nothing can reconnect between this check and the action.
  function currentConnection(trigger) {
    let connection;
    try {
      connection = controls.connection();
    } catch {
      throw new NotExecuted("connection_unavailable");
    }
    // Tool triggers also name the provider connection.
    const pins = Object.hasOwn(trigger, "connectionIdHash")
      ? [...callPins, "connectionIdHash"]
      : callPins;
    if (!matches(pick(trigger, pins), connection))
      throw new NotExecuted("connection_mismatch");
    return connection;
  }

  const boundary =
    (kind) =>
    async (trigger, { claimId }) => {
      const ending = new AbortController();
      const context = Object.freeze({ claimId, signal: ending.signal });

      // Does one action and returns when its effect was observed. The reply to
      // the action is needed as well, but proves nothing on its own.
      async function confirm(act, observe, expected, accepts = () => true) {
        const sentAtMs = clock.now();
        const effect = await before(trigger.recoveryDeadlineMs, () => {
          // Observe first. An effect can follow the action at once.
          let observed;
          try {
            observed = Promise.resolve(observe(trigger, context));
          } catch {
            throw new NotExecuted("observer_unavailable");
          }
          observed.catch(() => {}); // Reported after the action has replied.
          return (async () => {
            try {
              await act(trigger, context);
            } catch (error) {
              if (error instanceof FaultExecutionCancelled)
                throw new NotExecuted("not_executed");
              throw error;
            }
            return observed;
          })();
        });
        const atMs = effect?.atMs;
        if (
          !matches(expected, effect) ||
          !nat(atMs) ||
          atMs < sentAtMs ||
          atMs > clock.now() ||
          // The deadline can be a little late to wake.
          atMs >= trigger.recoveryDeadlineMs ||
          !accepts(effect)
        )
          throw new Error("unconfirmed");
        return { atMs };
      }

      try {
        if (!(clock.now() < trigger.recoveryDeadlineMs))
          throw new NotExecuted("recovery_timeout");
        const evidence = await injections[kind]({
          trigger,
          claimId,
          control: controls[kind],
          connection: currentConnection(trigger),
          before,
          confirm,
        });
        return Object.freeze({ status: "succeeded", kind, ...evidence });
      } catch (error) {
        // A control's error can quote a connection string, a credential or a raw
        // call ID. Keep neither its message nor the error itself.
        throw error instanceof NotExecuted
          ? new FaultExecutionCancelled(error.message)
          : new FaultExecutionUnknown(`${kind}_unconfirmed`);
      } finally {
        ending.abort();
      }
    };

  return Object.freeze(
    Object.fromEntries(FAULT_KINDS.map((kind) => [kind, boundary(kind)])),
  );
}
