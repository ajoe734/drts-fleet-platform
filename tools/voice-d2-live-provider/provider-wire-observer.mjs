import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

/**
 * Pure wiring: subscribes to the worker's own in-process provider-wire
 * observation stream and forwards each genuine NativeProviderObservation to
 * `report`. A delivery failure in `report` must never affect the real
 * connection the worker is observing.
 */
export function installProviderWireObserver({ subscribe, report }) {
  return subscribe((event) => {
    try {
      report(event);
    } catch {
      // Observation delivery failure leaves evidence missing, never crashes.
    }
  });
}

/**
 * Answers the parent's request to close one provider connection. The worker's
 * own observation reports the disconnect; this only says whether a close
 * happened. A candidate without `close` answers false.
 */
export function answerCloseRequest(message, { close, reply }) {
  if (message?.kind !== "close_provider_connection") return;
  let closed = false;
  try {
    closed = close?.(message.connection_sha256) === true;
  } catch {
    // Answered as not closed.
  }
  reply({ kind: "provider_connection_close_result", closed });
}

// Opt-in only: the D2 harness Job spawns the candidate worker as a separate
// `--import`-preloaded child process (see job-runner.mjs), sets
// D2_PROVIDER_WIRE_OBSERVE=1 only for that isolated run, and relies on this
// same IPC channel already used by c07-provider-observer.mjs. The worker's
// own `subscribeNativeProviderObservation` and
// `closeObservedNativeProviderConnection` (hosted-native-websocket.ts) are
// default-off, in-process APIs -- this never monkey-patches a global WebSocket
// constructor or rewrites product code.
if (
  typeof process.send === "function" &&
  process.env.D2_PROVIDER_WIRE_OBSERVE === "1"
) {
  try {
    const workerDist = dirname(resolve(process.argv[1]));
    const hostedWebsocketPath = join(
      workerDist,
      "providers/native-voice/hosted-native-websocket.js",
    );
    const loadWorkerModule = createRequire(hostedWebsocketPath);
    const {
      subscribeNativeProviderObservation,
      closeObservedNativeProviderConnection,
    } = loadWorkerModule(hostedWebsocketPath);
    const send = (row) => {
      if (process.connected) process.send(row, () => {});
    };
    const unsubscribe = installProviderWireObserver({
      subscribe: subscribeNativeProviderObservation,
      report: (event) => send({ kind: "provider_wire_observation", event }),
    });
    process.on("message", (message) =>
      answerCloseRequest(message, {
        close: closeObservedNativeProviderConnection,
        reply: send,
      }),
    );
    // Listening must not keep a worker alive that would otherwise exit.
    process.channel.unref();
    // The subscription lives for the whole worker process lifetime (one
    // Job run, one candidate worker) -- releasing it on exit matches
    // subscribeNativeProviderObservation's own "subscribe before starting
    // the hosted run" contract without requiring a narrower completion
    // signal this preload hook has no way to observe.
    process.once("exit", unsubscribe);
  } catch {
    // An incompatible product SHA yields missing evidence, never a crash.
  }
}
