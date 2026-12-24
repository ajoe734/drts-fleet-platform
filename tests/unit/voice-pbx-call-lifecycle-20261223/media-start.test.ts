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
// @ts-expect-error -- untyped harness module
import { AriLoopbackProtocolCore } from "../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";

/**
 * DEV-FIX-827AE0DC0283D26A, for VOICE-E2E-ASTERISK-001.
 *
 * The greeting is the one Asterisk 22.12.0 sent in that card's isolated
 * call (`.local/voice-e2e-asterisk-001/diagnostic-f487dcfc2-1/completed/
 * facts.json`, `mediaText[0]`), unedited. `_create_event_MEDIA_START` in
 * the pinned `channels/chan_websocket.c` (L253-L263) always prints these
 * eight fields, in this order and nothing else, so the parser accepts no
 * other shape (DEV-FIX-584B361ED60225F6). Every refused greeting below is
 * this one with a single change.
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
const FIELDS = [
  "connection_id",
  "channel",
  "channel_id",
  "format",
  "optimal_frame_size",
  "ptime",
  "passthrough",
  "unbuffered",
] as const;

const fieldOf = (name: string) =>
  GREETING.split(" ").find((token) => token.startsWith(`${name}:`))!;
const withField = (name: string, value: string) =>
  GREETING.replace(fieldOf(name), `${name}:${value}`);
const without = (...names: string[]) =>
  names.reduce((text, name) => text.replace(` ${fieldOf(name)}`, ""), GREETING);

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

  it("reads both values the driver can print for passthrough and unbuffered", () => {
    for (const name of ["passthrough", "unbuffered"]) {
      expect(parseMediaStartFrame(withField(name, "true"))).toEqual(EXPECTED);
    }
  });

  it("is what the local ARI simulation sends", () => {
    const core = new AriLoopbackProtocolCore({
      ariUsername: "user",
      ariPassword: "password",
      stasisAppName: "drts-voice",
      carrierEndpointName: "carrier-trunk",
    });
    const { body } = core.handleAriHttpRequest({
      method: "POST",
      path: "/ari/channels/externalMedia",
      query: { app: "drts-voice", format: "ulaw", data: "session-1" },
      authHeader: `Basic ${Buffer.from("user:password").toString("base64")}`,
    });
    const connectionId = body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
    const greeting: string = core.buildMediaStartGreeting(connectionId);
    expect(parseMediaStartFrame(greeting)).toEqual({
      ...EXPECTED,
      connectionId,
      channel: body.name,
    });
    expect(greeting).toContain(` channel_id:${body.id} `);
  });
});

describe("MEDIA_START that must still be refused", () => {
  const malformed: [string, string][] = [
    ...FIELDS.flatMap((name, index): [string, string][] => {
      const field = fieldOf(name);
      const next = FIELDS[index + 1];
      return [
        [`missing ${name}`, without(name)],
        [`repeated ${name} at the end`, `${GREETING} ${field}`],
        [
          `repeated ${name} in place`,
          GREETING.replace(field, `${field} ${field}`),
        ],
        [`empty ${name}`, withField(name, "")],
        [
          `unknown field before ${name}`,
          GREETING.replace(field, `media_direction:both ${field}`),
        ],
        ...(next
          ? ([
              [
                `${next} before ${name}`,
                GREETING.replace(
                  `${field} ${fieldOf(next)}`,
                  `${fieldOf(next)} ${field}`,
                ),
              ],
            ] as [string, string][])
          : []),
      ];
    }),
    [
      "the Asterisk 22.6.0 greeting",
      without("channel_id", "passthrough", "unbuffered"),
    ],
    [
      "all fields in reverse order",
      ["MEDIA_START", ...GREETING.split(" ").slice(1).reverse()].join(" "),
    ],
    ["unknown field at the end", `${GREETING} media_direction:both`],
    ...["passthrough", "unbuffered"].flatMap((name) =>
      ["maybe", "True", "1", "falsey"].map((value): [string, string] => [
        `${name}:${value}`,
        withField(name, value),
      ]),
    ),
    ...["optimal_frame_size", "ptime"].flatMap((name) =>
      [
        "-20",
        "+20",
        "020",
        "20.0",
        "2e1",
        "0x14",
        "20ms",
        "NaN",
        "9".repeat(20),
      ].map((value): [string, string] => [
        `${name}:${value}`,
        withField(name, value),
      ]),
    ),
    ["a token without a name", `${GREETING} :false`],
    ["a token without a value separator", `${GREETING} unbuffered`],
    ["two spaces between fields", GREETING.replace(" format:", "  format:")],
    ["a line break between fields", GREETING.replace(" format:", "\nformat:")],
    ["a space before the event", ` ${GREETING}`],
    ["a space after the last field", `${GREETING} `],
    ["a line break after the last field", `${GREETING}\n`],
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
