// The meter on the production gateway, media socket and readback player. Only
// the TCP connections to the PBX are replaced.
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachLineLevelMeters } from "../../../apps/voice-media-worker/src/diagnostics/line-level/attach";
import { estimateEcho } from "../../../apps/voice-media-worker/src/diagnostics/line-level/estimate-echo";
import type { EstimateEcho } from "../../../apps/voice-media-worker/src/diagnostics/line-level/line-level-meter";
import {
  muLawToPcm16,
  pcm16ToMuLaw,
} from "../../../apps/voice-media-worker/src/media/audio-codec";
import { AriHttpClient } from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import type { PbxWebSocketLike } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import { createPbxConfirmationReadbackAudioPlayer } from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
// @ts-expect-error -- untyped harness module
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import { makeValidAsteriskWav } from "../voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { FRAME, speech } from "./line";

const SESSION = "voice-session-0912345678";
const CALLER = "0912345678";
const SILENCE = new Uint8Array(FRAME).fill(0xff);
const prompt = speech(["b01-instant-booking"]).slice(0, 6 * 8_000);

function wavOf(samples: Int16Array): Uint8Array {
  const wav = makeValidAsteriskWav(samples.length);
  const view = new DataView(wav.buffer);
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, sample, true));
  return wav;
}

class Socket implements PbxWebSocketLike {
  private readonly listeners = new Map<string, (event: any) => void>();
  constructor(private readonly onSend: (data: string | Uint8Array) => void) {}
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, listener);
  }
  send(data: string | Uint8Array) {
    this.onSend(data);
  }
  close() {
    this.fire("close");
  }
  fire(type: string, event: object = {}) {
    this.listeners.get(type)?.(event);
  }
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
      "performance",
    ],
  });
  vi.setSystemTime("2026-12-24T00:00:00Z");
});
afterEach(() => vi.useRealTimers());

/** One call with one readback over a line that returns `ratio` of it. */
async function place(options: { ratio: number; interruptAtMs?: number }) {
  const core = new AriLoopbackProtocolCore({
    ariUsername: "u",
    ariPassword: "p",
    stasisAppName: "app",
    carrierEndpointName: "trunk",
  });
  const wire: string[] = [];
  let connection = "";
  const gateway = new PbxGateway(
    {
      stasisAppName: "app",
      carrierEndpointName: "trunk",
      negotiatedFormat: "ulaw",
      ariHttpBaseUrl: "http://ari.invalid",
      ariWsBaseUrl: "ws://ari.invalid",
      ariUsername: "u",
      ariPassword: "p",
    },
    new AriHttpClient({
      baseUrl: "http://ari.invalid",
      ariUsername: "u",
      ariPassword: "p",
      fetchImpl: (async (url: URL, init: RequestInit) => {
        const { status, body } = core.handleAriHttpRequest({
          method: init.method ?? "GET",
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          authHeader: (init.headers as Record<string, string>).authorization,
        });
        return {
          ok: status < 300,
          status,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      }) as unknown as typeof fetch,
    }),
    {
      admitCall: async () => ({
        sessionId: SESSION,
        callAuthorityToken: "authority",
        lineCapability: { token: "line" } as never,
      }),
    },
    (url) => {
      connection = new URL(url).pathname.split("/").at(-1)!;
      const socket = new Socket((data) => {
        wire.push(
          typeof data === "string"
            ? data.replace(/[0-9a-f-]{36}/, "id")
            : Buffer.from(data).toString("base64"),
        );
        core.handleWorkerMediaFrame(connection, data);
      });
      core.mediaSockets.set(connection, {
        closed: false,
        sendText: (data: string) => socket.fire("message", { data }),
        sendBinary: (chunk: Uint8Array) =>
          socket.fire("message", { data: chunk.slice().buffer }),
      });
      setTimeout(() => {
        socket.fire("open");
        socket.fire("message", {
          data: core.buildMediaStartGreeting(connection),
        });
      }, 1);
      return socket;
    },
    () => {
      const socket = new Socket(() => undefined);
      core.eventListeners.add((data: string) =>
        socket.fire("message", { data }),
      );
      setTimeout(() => socket.fire("open"), 1);
      return socket;
    },
  );
  const heard: number[] = [];
  gateway.on("audio.inbound", ({ chunk }) => heard.push(chunk.length));
  gateway.start();
  await vi.advanceTimersByTimeAsync(5);
  core.triggerSyntheticInboundCall({ dnis: "19000", callerNumber: CALLER });
  await vi.advanceTimersByTimeAsync(20);

  const echo = pcm16ToMuLaw(prompt.map((s) => Math.round(s * options.ratio)));
  let playsFrom = Infinity;
  const line = async (ms: number) => {
    for (let t = 0; t < ms; t += 20) {
      const at = (performance.now() - playsFrom - 200) * 8;
      const start = Math.round(at / FRAME) * FRAME;
      core.mediaSockets
        .get(connection)
        .sendBinary(
          start >= 0 && start < echo.length
            ? echo.slice(start, start + FRAME)
            : SILENCE,
        );
      await vi.advanceTimersByTimeAsync(20);
    }
  };
  await line(2_000);
  const cancel = new AbortController();
  const transmitted: number[] = [];
  let result: boolean | undefined;
  playsFrom = performance.now();
  void createPbxConfirmationReadbackAudioPlayer(gateway, async () =>
    wavOf(prompt),
  )(
    {
      sessionId: SESSION,
      confirmationId: "c",
      text: "摘要",
      result: {} as never,
    },
    cancel.signal,
    (frame) => transmitted.push(frame.length),
  ).then((ok) => (result = ok));
  await line(options.interruptAtMs ?? 6_100);
  if (options.interruptAtMs !== undefined) {
    gateway.flush(SESSION);
    playsFrom = Infinity;
  }
  await line(5_200);
  gateway.stop();
  await new Promise((resolve) => setImmediate(resolve));
  return { result, transmitted: transmitted.length, heard: heard.length, wire };
}

/** Every value in the line that was printed. */
function values(value: unknown): unknown[] {
  return value !== null && typeof value === "object"
    ? Object.values(value).flatMap(values)
    : [value];
}

describe("line level meters on the PBX gateway", () => {
  let detach: (() => void) | undefined;
  let lines: string[];
  const attach = (estimate: EstimateEcho = async (i) => estimateEcho(i)) => {
    lines = [];
    detach = attachLineLevelMeters(
      PbxGateway.prototype,
      (line) => lines.push(line),
      estimate,
    );
  };
  afterEach(() => detach?.());

  it("reports one readback as numbers only", async () => {
    attach();
    const { result } = await place({ ratio: 0.03 });
    expect(result).toBe(true);
    expect(lines).toHaveLength(1);
    const { lineLevel } = JSON.parse(lines[0]!);
    expect(lineLevel.playedMs).toBe(6_000);
    expect(lineLevel.echo.pct).toBeGreaterThan(2.8);
    expect(lineLevel.echo.pct).toBeLessThan(3.2);
    expect(Math.abs(lineLevel.echo.delayMs - 200)).toBeLessThanOrEqual(20);
    for (const value of values(lineLevel)) expect(value).toBeTypeOf("number");
    // Neither the caller, the call nor its audio can be read from it.
    expect(lines[0]).not.toContain(CALLER);
    expect(lines[0]).not.toContain(SESSION);
    expect(lines[0]!.length).toBeLessThan(700);
  });

  it.each([
    { name: "a full readback", interruptAtMs: undefined },
    { name: "an interrupted readback", interruptAtMs: 2_000 },
  ])("changes nothing on the wire: $name", async ({ interruptAtMs }) => {
    const options = {
      ratio: 0.03,
      ...(interruptAtMs === undefined ? {} : { interruptAtMs }),
    };
    const before = await place(options);
    attach();
    const after = await place(options);
    expect(after).toEqual(before);
    expect(before.result).toBe(interruptAtMs === undefined);
    expect(before.wire.length).toBeGreaterThan(300);
    expect(JSON.parse(lines[0]!).lineLevel.interrupted).toBe(
      interruptAtMs === undefined ? undefined : 1,
    );
  });

  it("does not disturb the call when it fails itself", async () => {
    const before = await place({ ratio: 0.03 });
    attach(async () => {
      throw new Error("estimate failed");
    });
    expect(await place({ ratio: 0.03 })).toEqual(before);
    expect(lines).toEqual(['{"lineLevel":{"failed":1}}']);
    detach!();
    attach(() => {
      throw new Error("estimate failed at once");
    });
    expect(await place({ ratio: 0.03 })).toEqual(before);
    expect(lines).toEqual(['{"lineLevel":{"failed":1}}']);
  });

  it("is absent unless it is preloaded", async () => {
    const own = () => Object.getOwnPropertyDescriptors(PbxGateway.prototype);
    const original = own();
    attach();
    expect(own().sendAudio.value).not.toBe(original.sendAudio.value);
    detach!();
    detach = undefined;
    expect(own()).toEqual(original);
    expect(own().sendAudio.value).toBe(original.sendAudio.value);

    // Nothing in the worker refers to it.
    const root = "apps/voice-media-worker/src";
    const users = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.startsWith("diagnostics"))
      .filter((file) =>
        /diagnostics\/line-level/.test(readFileSync(`${root}/${file}`, "utf8")),
      );
    expect(users).toEqual([]);
  });

  it("decodes what the route decodes", () => {
    // Guards the levels above against a change of the shared codec.
    expect(muLawToPcm16(Uint8Array.of(0xff, 0x80, 0x00))).toEqual(
      Int16Array.of(0, 32_124, -32_124),
    );
  });
});
