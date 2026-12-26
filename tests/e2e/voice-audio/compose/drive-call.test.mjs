import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";
import { ENTITY_ID } from "../asterisk/isolated/staging.mjs";
import { packetProfile, checkBridge } from "./drive-call.mjs";

function packets({
  codec = "PCMU/8000",
  pt = 0,
  size = 160,
  delta = size,
} = {}) {
  const message = (request, from, to, port) => ({
    from,
    to,
    payload: Buffer.from(
      [
        request,
        "Call-ID: dialog",
        "CSeq: 1 INVITE",
        "",
        "v=0",
        "c=IN IP4 127.0.0.1",
        `m=audio ${port} RTP/AVP 0`,
        `a=rtpmap:0 ${codec}`,
        "",
      ].join("\r\n"),
    ),
  });
  return [
    message("INVITE sip:pbx@127.0.0.1 SIP/2.0", 15061, 15060, 16000),
    message("SIP/2.0 200 OK", 15060, 15061, 20000),
    ...[0, 1, 2].map((i) => ({
      from: 16000,
      to: 20000,
      payload: encodeRtpPacket({
        payloadType: pt,
        sequenceNumber: 65534 + i,
        timestamp: 0xffffff60 + i * delta,
        ssrc: 42,
        payload: Buffer.alloc(size),
      }),
    })),
  ];
}
test("ptime follows PCMU RTP timestamps and payload across wrap, not a fixed 20 ms setting", () => {
  for (const size of [80, 160, 320])
    assert.deepEqual(packetProfile(packets({ size }), "dialog"), {
      codec: "PCMU",
      sampleRateHz: 8000,
      channels: 1,
      packetizationMs: size / 8,
    });
});
test("no packet pin from fewer than three frames, foreign dialog, clock, payload or unbound port", () => {
  const wrong = packets();
  wrong.at(-1).to++;
  for (const invalid of [
    packets().slice(0, -1),
    wrong,
    packets({ codec: "PCMA/8000" }),
    packets({ pt: 8 }),
    packets({ delta: 80 }),
  ])
    assert.equal(packetProfile(invalid, "dialog"), undefined);
  assert.equal(packetProfile(packets(), "another"), undefined);
});

test("Stasis and both sides of a single ExternalMedia bridge must identify this SIP dialog", () => {
  const events = ["PJSIP/spike-endpoint-0001", "WebSocket/media"].flatMap(
    (name, i) => {
      const channel = { name, id: String(i), protocol_id: "dialog" };
      return [
        { type: "StasisStart", asterisk_id: ENTITY_ID, channel },
        { type: "ChannelEnteredBridge", channel, bridge: { id: "bridge" } },
      ];
    },
  );
  assert.deepEqual(checkBridge(events, "dialog"), {
    caller: "0",
    media: "1",
    bridge: "bridge",
  });
  assert.throws(() => checkBridge(events, "another"), /unbound_stasis/u);
  assert.throws(
    () => checkBridge([...events, events[0]], "dialog"),
    /unbound_stasis/u,
  );
  events.at(-1).bridge.id = "foreign";
  assert.throws(() => checkBridge(events, "dialog"), /unbound_bridge/u);
});
