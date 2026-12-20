import assert from "node:assert/strict";
import { test } from "node:test";
import {
  artifactRef,
  digestBytes,
  observedShape,
} from "../evidence/format.mjs";
import { createCorrelationHasher } from "../evidence/validate.mjs";
import { analyzeBidirectionalCall } from "./track-analysis.mjs";

const runKey = Buffer.alloc(32, 23);
const id = createCorrelationHasher(runKey);
const hash = (name) => id("fixture", name);
const callIdHash = hash("call");
const channelIdHash = hash("channel");
const callerSource = "ua_to_pbx_rtp";
const assistantSource = "pbx_to_ua_rtp";

function capture() {
  function packet(direction, sequenceNumber, timestamp, arrivalMs) {
    const caller = direction === "caller";
    const payload = Buffer.alloc(160);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = caller ? (i % 2 ? 0x20 : 0xa0) : i % 4 < 2 ? 0x30 : 0xb0;
    }
    if (sequenceNumber === 65535) {
      payload.set(caller ? [0xff, 0x7f, 0x00, 0x80] : [0xff, 0x80]);
    }
    return {
      direction,
      callIdHash,
      channelIdHash,
      source: caller ? callerSource : assistantSource,
      ssrc: caller ? 101 : 202,
      payloadType: 0,
      sequenceNumber,
      timestamp,
      arrivalMs,
      payload,
    };
  }
  // Caller starts one frame late, then receives the pre-wrap frame,
  // a duplicate and a gap. The assistant wraps in order.
  return [
    packet("caller", 0, 0, 40),
    packet("caller", 65535, 4294967136, 44),
    packet("caller", 0, 0, 46),
    packet("caller", 2, 320, 100),
    packet("callee", 65535, 4294967216, 120),
    packet("callee", 0, 80, 140),
    packet("callee", 1, 240, 162),
  ];
}

test("raw analysis cannot be used as observed media or a full WAV digest", () => {
  const { tracks } = analyzeBidirectionalCall(capture());
  const { description, wavBytes } = tracks.caller;
  assert.equal(description.sha256, digestBytes(wavBytes.subarray(44)));
  assert.notEqual(description.sha256, digestBytes(wavBytes));
  assert.equal(description.silentFrameCount, 1);
  assert.throws(
    () => observedShape({ media: tracks }, "observed"),
    /unknown_field/,
  );
});
