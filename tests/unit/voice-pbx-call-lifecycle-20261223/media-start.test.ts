import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ASTERISK_PINNED_VERSION } from "../../../infra/gcp/voice-pbx/lib/constants";
import type { AriClient } from "../../../apps/voice-media-worker/src/pbx/ari-client";
import {
  parseMediaStartFrame,
  validateMediaStartAgainstCarrierContract,
} from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import { ExternalMediaSocket } from "../../../apps/voice-media-worker/src/pbx/external-media-socket";
import type { PbxWebSocketEvent } from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import {
  StasisCallController,
  type PbxCallAdmission,
} from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";

/**
 * DEV-FIX-827AE0DC0283D26A, for VOICE-E2E-ASTERISK-001.
 *
 * The greeting is the one Asterisk 22.12.0 sent in that card's isolated
 * call (`.local/voice-e2e-asterisk-001/diagnostic-f487dcfc2-1/completed/
 * facts.json`, `mediaText[0]`), unedited. `_create_event_MEDIA_START` in
 * the pinned `channels/chan_websocket.c` (L229-L267) prints these eight
 * fields in this order.
 */
const CONNECTION_ID = "c72171fb-8154-45af-9df5-a1d3d052667b";
const CHANNEL = "WebSocket/INCOMING/0x79e0a8004150";
const GREETING = `MEDIA_START connection_id:${CONNECTION_ID} channel:${CHANNEL} channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false`;
const EXPECTED = {
  connectionId: CONNECTION_ID,
  channel: CHANNEL,
  format: "ulaw",
  optimalFrameSize: 160,
  ptimeMs: 20,
};
const REQUIRED = [
  "connection_id",
  "channel",
  "format",
  "optimal_frame_size",
  "ptime",
] as const;

const fieldOf = (name: string) =>
  GREETING.split(" ").find((token) => token.startsWith(`${name}:`))!;
const withField = (name: string, value: string) =>
  GREETING.replace(fieldOf(name), `${name}:${value}`);

function mediaSocket() {
  const listeners = new Map<string, (event: PbxWebSocketEvent) => void>();
  return {
    send: vi.fn(),
    close: vi.fn(),
    addEventListener(
      type: string,
      listener: (event: PbxWebSocketEvent) => void,
    ) {
      listeners.set(type, listener);
    },
    receive(data: string | Uint8Array) {
      listeners.get("message")?.({ data });
    },
  };
}

/** One admitted call whose ExternalMedia leg ARI registered as
 * `CONNECTION_ID`. Only ARI and the WebSocket are doubles. */
async function admittedCall() {
  const ari: AriClient = {
    answerChannel: async () => {},
    hangupChannel: async () => {},
    createBridge: async (id) => ({ id }),
    addChannelToBridge: async () => {},
    removeChannelFromBridge: async () => {},
    destroyBridge: async () => {},
    createExternalMediaChannel: async () => ({
      id: "1798052089.1",
      name: CHANNEL,
      channelvars: { MEDIA_WEBSOCKET_CONNECTION_ID: CONNECTION_ID },
    }),
  };
  const controller = new StasisCallController(
    ari,
    {
      admitCall: async () =>
        ({
          sessionId: "session-1",
          callAuthorityToken: "authority",
          lineCapability: { token: "line" },
        }) as PbxCallAdmission,
    },
    {
      stasisAppName: "drts-voice",
      carrierEndpointName: "carrier-trunk",
      negotiatedFormat: "ulaw",
    },
  );
  const started = vi.fn();
  controller.on("media.started", started);
  await controller.handleEvent({
    type: "StasisStart",
    application: "drts-voice",
    args: ["0288001000"],
    channel: { id: "1798052089.0", name: "PJSIP/carrier-trunk-00000001" },
  });
  const socket = mediaSocket();
  const ready = vi.fn();
  const inbound = vi.fn();
  new ExternalMediaSocket(CONNECTION_ID, socket, controller, {
    onReady: ready,
    onInboundAudio: inbound,
  });
  return { controller, started, socket, ready, inbound };
}

describe("MEDIA_START from the pinned Asterisk release", () => {
  it("is read from the pinned chan_websocket.c, so a new pin must recheck this greeting", () => {
    expect(ASTERISK_PINNED_VERSION).toBe("22.12.0");
    expect(
      readFileSync(
        resolve(
          __dirname,
          "../../../infra/gcp/voice-pbx/asterisk-modules/asterisk-22.12.0-media.sha256",
        ),
        "utf8",
      ),
    ).toContain(
      "899b1a8a640509245679b2f7c55cf6c76be93fde6f9bf8c7871739e69b996368  channels/chan_websocket.c",
    );
  });

  it("connects the call and carries audio in both directions", async () => {
    const parsed = parseMediaStartFrame(GREETING);
    expect(parsed).toEqual(EXPECTED);
    expect(validateMediaStartAgainstCarrierContract(parsed!)).toEqual([]);

    const f = await admittedCall();
    f.socket.receive(GREETING);
    expect(f.ready).toHaveBeenCalledExactlyOnceWith("session-1");
    expect(f.started).toHaveBeenCalledExactlyOnceWith({
      connectionId: CONNECTION_ID,
      sessionId: "session-1",
      format: "ulaw",
      ptimeMs: 20,
      optimalFrameSize: 160,
    });
    expect(f.socket.send).not.toHaveBeenCalledWith("HANGUP");
    expect(f.socket.close).not.toHaveBeenCalled();

    const caller = new Uint8Array(160).fill(0x7f);
    f.socket.receive(caller);
    expect(f.inbound).toHaveBeenCalledExactlyOnceWith("session-1", caller);
  });

  it("reads fields by name, whatever their order and whichever extra fields the driver prints", () => {
    const [event, ...fields] = GREETING.split(" ");
    expect(
      parseMediaStartFrame([event, ...fields.reverse()].join(" ")),
    ).toEqual(EXPECTED);
    expect(parseMediaStartFrame(`${GREETING} media_direction:both`)).toEqual(
      EXPECTED,
    );
  });
});

describe("MEDIA_START that must still be refused", () => {
  const malformed: [string, string][] = [
    ...REQUIRED.flatMap((name): [string, string][] => [
      [`missing ${name}`, GREETING.replace(` ${fieldOf(name)}`, "")],
      [`repeated ${name}`, `${GREETING} ${fieldOf(name)}`],
      [`empty ${name}`, withField(name, "")],
    ]),
    ["repeated extra field", `${GREETING} passthrough:false`],
    ...["optimal_frame_size", "ptime"].flatMap((name) =>
      ["-20", "+20", "20.0", "2e1", "0x14", "20ms", "NaN", "9".repeat(20)].map(
        (value): [string, string] => [
          `${name}:${value}`,
          withField(name, value),
        ],
      ),
    ),
    ["a token without a name", `${GREETING} :false`],
    ["a token without a value separator", `${GREETING} unbuffered`],
    ["two spaces between fields", GREETING.replace(" format:", "  format:")],
    ["a line break between fields", GREETING.replace(" format:", "\nformat:")],
    ["no fields", "MEDIA_START"],
    ["another event", GREETING.replace("MEDIA_START", "MEDIA_STARTED")],
    [
      "the JSON message format",
      JSON.stringify({ event: "MEDIA_START", connection_id: CONNECTION_ID }),
    ],
  ];

  it.each(malformed)(
    "hangs up instead of guessing: %s",
    async (_case, greeting) => {
      expect(parseMediaStartFrame(greeting)).toBeNull();
      const f = await admittedCall();
      f.socket.receive(greeting);
      expect(f.ready).not.toHaveBeenCalled();
      expect(f.started).not.toHaveBeenCalled();
      expect(f.socket.send).toHaveBeenCalledExactlyOnceWith("HANGUP");
      expect(f.socket.close).toHaveBeenCalledOnce();
      f.socket.receive(new Uint8Array(160));
      expect(f.inbound).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["codec", withField("format", "opus"), /not an allowed carrier codec/],
    ["ptime", withField("ptime", "15"), /not an allowed carrier ptime/],
    [
      "passthrough frame size",
      withField("optimal_frame_size", "0"),
      /must be positive/,
    ],
  ])(
    "refuses a well-formed greeting outside the carrier contract (%s)",
    async (_case, greeting, reason) => {
      expect(parseMediaStartFrame(greeting)).not.toBeNull();
      const f = await admittedCall();
      expect(
        f.controller.handleExternalMediaTextFrame(CONNECTION_ID, greeting),
      ).toEqual({ kind: "rejected", reason: expect.stringMatching(reason) });
      expect(f.started).not.toHaveBeenCalled();
    },
  );

  it("refuses a connection_id other than the one the socket was opened for", async () => {
    const f = await admittedCall();
    const foreign = withField("connection_id", "another-connection");
    expect(
      f.controller.handleExternalMediaTextFrame(CONNECTION_ID, foreign),
    ).toEqual({ kind: "rejected", reason: "connection_id_mismatch" });
    expect(f.started).not.toHaveBeenCalled();
    f.socket.receive(foreign);
    expect(f.ready).not.toHaveBeenCalled();
    expect(f.socket.send).toHaveBeenCalledExactlyOnceWith("HANGUP");
  });

  it("refuses a replayed greeting", async () => {
    const f = await admittedCall();
    expect(
      f.controller.handleExternalMediaTextFrame(CONNECTION_ID, GREETING),
    ).toMatchObject({ kind: "media_start", sessionId: "session-1" });
    expect(
      f.controller.handleExternalMediaTextFrame(CONNECTION_ID, GREETING),
    ).toEqual({ kind: "rejected", reason: "replayed_media_start" });
    expect(f.started).toHaveBeenCalledOnce();
  });

  it("refuses a connection ARI never registered", async () => {
    const f = await admittedCall();
    expect(
      f.controller.handleExternalMediaTextFrame(
        "never-registered",
        withField("connection_id", "never-registered"),
      ),
    ).toEqual({ kind: "rejected", reason: "unknown_connection_id" });
    expect(f.started).not.toHaveBeenCalled();
  });
});
