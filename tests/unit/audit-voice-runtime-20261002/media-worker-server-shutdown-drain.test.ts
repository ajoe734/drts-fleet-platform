import { describe, it, expect, vi } from "vitest";
import { MediaWorkerServer } from "../../../apps/voice-media-worker/src/server/media-worker-server";
import type { VoiceSessionComposer } from "../../../apps/voice-media-worker/src/server/session-composer";

/**
 * Codex review round 6 (reopen, AUDIT-VOICE-RUNTIME-20261002) R11 scenario
 * (d): `MediaWorkerServer.stop()` closed every active session's channel
 * (synchronously starting the composer's ASR teardown) and then resolved
 * immediately, never once awaiting that teardown -- `drain()`'s final
 * `await this.stop()` inherited the same gap. A provider's bounded EOS
 * drain (e.g. `TwmAsrNetworkAdapter`'s configured `eosDrainMs`) could
 * easily still be running when the caller of `drain()`/`stop()` believed
 * shutdown had already finished.
 *
 * These tests exercise `stop()`/`drain()` directly against a minimal
 * `VoiceSessionComposer` boundary double exposing the drain/event API --
 * `VoiceSessionComposer.awaitPendingCloses` itself is covered against a
 * real ASR adapter double in `session-composer.test.ts`. The HTTP listener
 * is deliberately never started (`server.start()` is never called) --
 * this VM must not open a real listening socket -- which also proves the
 * awaited fix does not depend on `isRunning` being `true`.
 */

function pendingCloseComposer(): {
  composer: VoiceSessionComposer;
  resolveClose: () => void;
} {
  let resolveClose: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });
  const composer = {
    attach: () => undefined,
    get: () => undefined,
    on: () => undefined,
    drain: () => pending,
    awaitPendingCloses: () => pending,
  } as unknown as VoiceSessionComposer;
  return { composer, resolveClose: resolveClose! };
}

describe("AUDIT-VOICE-RUNTIME-20261002: MediaWorkerServer.stop()/drain() await the session composer's pending ASR teardown (R11 scenario d)", () => {
  it("stop() does not resolve until the composer's pending ASR teardown settles, even though the HTTP listener was never started", async () => {
    const { composer, resolveClose } = pendingCloseComposer();
    const server = new MediaWorkerServer({ sessionComposer: composer });

    let stopped = false;
    const stopPromise = server.stop().then(() => {
      stopped = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(stopped).toBe(false);

    resolveClose();
    await stopPromise;
    expect(stopped).toBe(true);
  });

  it("drain() does not resolve until the composer's pending ASR teardown settles, with no active sessions and no listener ever started", async () => {
    const { composer, resolveClose } = pendingCloseComposer();
    const server = new MediaWorkerServer({ sessionComposer: composer });

    let drained = false;
    const drainPromise = server.drain(5).then(() => {
      drained = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(drained).toBe(false);

    resolveClose();
    await drainPromise;
    expect(drained).toBe(true);
  });

  it.each(["provider drain", "pending close"] as const)("reports the configured deadline when %s stalls", async (stage) => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { composer, resolveClose } = pendingCloseComposer();
    if (stage === "pending close") composer.drain = async () => {};
    const server = new MediaWorkerServer({ sessionComposer: composer });
    const onDrained = vi.fn();
    const drainPromise = server.drain(25).then(onDrained);

    try {
      await vi.advanceTimersByTimeAsync(24);
      expect(onDrained).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onDrained).toHaveBeenCalledExactlyOnceWith({ drainedSessions: 0, timedOut: true });
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "[voice-media-worker] Graceful drain reached its deadline",
        { mediaTimedOut: true, pbxTimedOut: false },
      );
    } finally {
      resolveClose();
      await drainPromise;
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  it("uses one carrier drain for the authenticated HTTP route and an overlapping shutdown", async () => {
    let finishCarrierDrain!: (timedOut: boolean) => void;
    const result = new Promise<boolean>((resolve) => { finishCarrierDrain = resolve; });
    const drainPbx = vi.fn(() => result);
    const server = new MediaWorkerServer({ internalKey: "fixture-key", drainPbx });
    function request(method: string, url: string, key = "fixture-key"): number {
      const response = { statusCode: 0, setHeader() {}, end() {} };
      server.httpServer.emit(
        "request", { method, url, headers: { "x-drts-internal-key": key } }, response,
      );
      return response.statusCode;
    }

    expect(request("POST", "/drain", "wrong-key")).toBe(401);
    expect(drainPbx).not.toHaveBeenCalled();
    expect(request("POST", "/drain")).toBe(202);
    expect(request("GET", "/ready")).toBe(503);
    expect(request("GET", "/health")).toBe(200);
    const shutdown = server.drain(5);
    expect(drainPbx).toHaveBeenCalledOnce();
    finishCarrierDrain(true);
    await expect(shutdown).resolves.toMatchObject({ timedOut: true });
  });

  it("stop() still resolves promptly when no session composer is configured at all", async () => {
    const server = new MediaWorkerServer();
    await expect(server.stop()).resolves.toBeUndefined();
  });
});
