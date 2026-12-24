import { once } from "node:events";
import { Duplex, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../../../apps/voice-media-worker/src/server";
import { VoiceCallTurnCoordinator } from "../../../apps/voice-media-worker/src/dialogue/call-turn-coordinator";
import { MediaWorkerServer } from "../../../apps/voice-media-worker/src/server/media-worker-server";
import { FakeCallAuthority } from "../audit-voice-runtime-20261002/fake-call-authority";

const headers = { "x-drts-internal-key": "worker-test-key" };

async function composeWorker(environment: string) {
  vi.stubEnv("DRTS_ENV", environment);
  vi.stubEnv("VOICE_API_BASE_URL", undefined);
  vi.stubEnv("VOICE_PBX_ARI_HTTP_BASE_URL", undefined);
  vi.stubEnv("VOICE_NATIVE_ROUTE_ENABLED", "false");
  vi.stubEnv("VOICE_MEDIA_PROVIDER_NAME", "sandbox");
  vi.stubEnv("VOICE_MEDIA_INTERNAL_KEY", headers["x-drts-internal-key"]);

  // Exercise the CLI composition and real request handlers entirely in memory.
  const start = vi
    .spyOn(MediaWorkerServer.prototype, "start")
    .mockResolvedValue(0);
  const authority = new FakeCallAuthority();
  const signals = ["SIGINT", "SIGTERM"] as const;
  const previous = new Set(signals.flatMap((name) => process.listeners(name)));
  try {
    await main({ callAuthorityVerifier: authority });
  } finally {
    for (const name of signals) {
      for (const listener of process.listeners(name)) {
        if (!previous.has(listener)) process.removeListener(name, listener);
      }
    }
  }
  const worker = start.mock.contexts[0] as MediaWorkerServer;
  expect(worker.httpServer.listening).toBe(false);
  return { worker, authority };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("main keeps media controls separate from native conversation", () => {
  it.each(["test", "staging", "production"])(
    "reports a disabled native route as unavailable in %s",
    async (environment) => {
      const { worker } = await composeWorker(environment);
      const response = { statusCode: 0, setHeader() {}, end: vi.fn() };
      worker.httpServer.emit(
        "request",
        { method: "GET", url: "/ready", headers: {} },
        response,
      );
      expect(response.statusCode).toBe(503);
      expect(JSON.parse(response.end.mock.calls[0]![0])).toMatchObject({
        ready: false,
        reason: "voice_runtime_not_production_capable",
        detail: expect.stringMatching(/native voice route is disabled/i),
      });
    },
  );

  it("allows authorized media without attaching a second dialogue engine", async () => {
    const attach = vi.spyOn(VoiceCallTurnCoordinator.prototype, "attach");
    const { worker, authority } = await composeWorker("test");
    const { token } = authority.issue("call");
    const request = Object.assign(
      Readable.from([
        Buffer.from(JSON.stringify({ callAuthorityToken: token })),
      ]),
      { method: "POST", url: "/sessions", headers },
    );
    const response = { statusCode: 0, setHeader() {}, end: vi.fn() };
    worker.httpServer.emit("request", request, response);
    await vi.waitFor(() => expect(response.statusCode).toBe(201));
    const { grant } = JSON.parse(response.end.mock.calls[0]![0]);

    function upgrade(value: string) {
      const socket = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          done();
        },
      });
      worker.httpServer.emit(
        "upgrade",
        {
          url: `/ws?sessionId=call&grant=${value}`,
          headers: {
            ...headers,
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          },
        },
        socket,
        Buffer.alloc(0),
      );
      return socket;
    }

    try {
      expect(upgrade("invalid").destroyed).toBe(true);
      const socket = upgrade(grant.token);
      expect(attach).not.toHaveBeenCalled();
      const event = once(worker, "session.event");
      socket.push(Buffer.from([0x82, 1, 0]));
      await expect(event).resolves.toMatchObject([
        { sessionId: "call", event: { type: "asr.segment.final" } },
      ]);
      expect(attach).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
    }
    expect(worker.sessionCount).toBe(0);
  });
});
