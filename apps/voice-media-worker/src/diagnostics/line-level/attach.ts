// Watches the carrier legs of a PBX gateway from outside. The gateway, the
// route and the readback players do not know about it and are not changed:
// unless `register.ts` is preloaded, none of this is ever loaded.
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { PbxGateway } from "../../pbx/pbx-gateway";
import type { EchoEstimate, EchoInput } from "./estimate-echo";
import { LineLevelMeter, type EstimateEcho } from "./line-level-meter";

/** The estimate takes long enough to delay the audio of other calls, so it
 * runs on a thread that neither blocks nor outlives this process. */
export const estimateOnThread: EstimateEcho = (input: EchoInput) =>
  new Promise((resolve, reject) => {
    const worker = new Worker(join(__dirname, "estimate-worker.js"), {
      workerData: input,
      transferList: [
        input.played.buffer as ArrayBuffer,
        input.returned.buffer as ArrayBuffer,
      ],
      // Otherwise the thread would preload `register.ts` as well.
      execArgv: [],
      env: {},
    });
    worker.unref();
    worker.once("message", (echo: EchoEstimate | null) => resolve(echo));
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("line_level_estimate_ended")));
  });

/**
 * Meters every μ-law leg of every gateway made from `prototype`. Returns the
 * undo. Each replaced method calls the original first, returns or throws what
 * it did, and only then tells the meter. A failing meter is dropped.
 */
export function attachLineLevelMeters(
  prototype: PbxGateway,
  write: (line: string) => void,
  estimate: EstimateEcho = estimateOnThread,
): () => void {
  const original = {
    start: prototype.start,
    sendAudio: prototype.sendAudio,
    flush: prototype.flush,
    capturePlaybackFence: prototype.capturePlaybackFence,
    awaitPlaybackBoundary: prototype.awaitPlaybackBoundary,
  };
  const gateways = new WeakMap<PbxGateway, Map<string, LineLevelMeter>>();
  let calls = 0;
  const print = (report: object) =>
    write(JSON.stringify({ lineLevel: report }));

  const observe = (
    gateway: PbxGateway,
    sessionId: string | undefined,
    use: (meter: LineLevelMeter) => void,
  ) => {
    const meters = gateways.get(gateway);
    const meter = sessionId === undefined ? undefined : meters?.get(sessionId);
    if (!meter) return;
    try {
      use(meter);
    } catch {
      meters!.delete(sessionId!);
      print({ failed: 1 });
    }
  };
  const drop = (gateway: PbxGateway, sessionId: string | undefined) => {
    observe(gateway, sessionId, (meter) => meter.close());
    if (sessionId !== undefined) gateways.get(gateway)?.delete(sessionId);
  };

  prototype.start = function (this: PbxGateway) {
    if (!gateways.has(this)) {
      const meters = new Map<string, LineLevelMeter>();
      gateways.set(this, meters);
      this.on(
        "media.started",
        ({ sessionId, format }: { sessionId: string; format: string }) => {
          // The native route takes no other codec either.
          if (format !== "ulaw") return;
          meters.set(
            sessionId,
            new LineLevelMeter(++calls, estimate, print, () =>
              print({ failed: 1 }),
            ),
          );
        },
      );
      this.on(
        "audio.inbound",
        ({ sessionId, chunk }: { sessionId: string; chunk: Uint8Array }) => {
          const now = performance.now();
          observe(this, sessionId, (meter) => meter.received(chunk, now));
        },
      );
      for (const ended of ["media.closed", "call.ended", "call.rejected"])
        this.on(ended, ({ sessionId }: { sessionId?: string }) =>
          drop(this, sessionId),
        );
    }
    return original.start.call(this);
  };
  prototype.sendAudio = function (
    this: PbxGateway,
    sessionId,
    chunk,
    onTransmitted,
    onDiscarded,
  ) {
    return original.sendAudio.call(
      this,
      sessionId,
      chunk,
      () => {
        const now = performance.now();
        onTransmitted?.();
        observe(this, sessionId, (meter) => meter.played(chunk, now));
      },
      onDiscarded,
    );
  };
  prototype.flush = function (this: PbxGateway, sessionId) {
    original.flush.call(this, sessionId);
    observe(this, sessionId, (meter) => meter.flushed(performance.now()));
  };
  prototype.capturePlaybackFence = function (this: PbxGateway, sessionId) {
    const fence = original.capturePlaybackFence.call(this, sessionId);
    observe(this, sessionId, (meter) => meter.opened());
    return fence;
  };
  // Of all controlled playback, only the confirmation readback ends here.
  prototype.awaitPlaybackBoundary = function (
    this: PbxGateway,
    sessionId,
    fence,
    signal,
  ) {
    const boundary = original.awaitPlaybackBoundary.call(
      this,
      sessionId,
      fence,
      signal,
    );
    boundary.then(
      () => {
        const now = performance.now();
        observe(this, sessionId, (meter) => meter.completed(now));
      },
      () => observe(this, sessionId, (meter) => meter.interrupted()),
    );
    return boundary;
  };
  return () => void Object.assign(prototype, original);
}
