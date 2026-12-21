import assert from "node:assert/strict";
import { test } from "node:test";
import { manifestSha256 } from "../evidence/format.mjs";
import { fixture } from "./capture-window-validation.test.mjs";
import { buildTrackEvidence } from "./track-evidence.mjs";

function checkBoundary(input, exactEnd) {
  const build = (endedMs) =>
    buildTrackEvidence({ ...input, sip: { ...input.sip, endedMs } });
  const media = build(exactEnd);
  assert.equal(
    manifestSha256(media),
    "6088e27c89a0303acd602fed49db6ea8b37fc5775cc066cc3d4f57f3b7771bf2",
  );
  assert.deepEqual(media.caller.wav, input.media.caller.wav);
  assert.deepEqual(media.assistant.wav, input.media.assistant.wav);
  assert.throws(() => build(exactEnd - 1), {
    path: "packets",
    code: "arrival_span_exceeds_sip_window",
  });
  return media;
}

test("a reordered first receipt bounds 880 ms without charging a WAV frame for wrap or loss", () => {
  const input = fixture(758);
  assert.equal(input.packets.length, 7);
  assert.equal(input.packets[0].sequenceNumber, 0);
  assert.equal(input.packets[0].arrivalMs, 40);
  assert.equal(input.packets.at(-1).arrivalMs, 920);
  const media = checkBoundary(input, 900);
  assert.equal(media.callerCaptureStartedMs, 20);
  assert.equal(media.caller.firstSequence, 65535);
  assert.equal(media.caller.lostPackets, 1);
  assert.equal(media.caller.durationMs, 80);
});

for (const delay of [759, 778]) {
  test(`rejects ${122 + delay} ms even though INVITE to hangup spans 900 ms`, () => {
    for (const offset of [-40, 0, 10000.25]) {
      const input = fixture(delay, offset);
      assert.throws(() => buildTrackEvidence(input), {
        path: "packets",
        code: "arrival_span_exceeds_sip_window",
      });
    }
  });
}

test("an assistant-first capture bounds a delayed caller by the assistant origin", () => {
  for (const shift of [0, 3214.1]) {
    const input = fixture(0, shift);
    for (const p of input.packets) {
      if (p.direction === "caller") p.arrivalMs += 800;
    }
    input.packets.sort((a, b) => a.arrivalMs - b.arrivalMs);
    // Assistant sample zero at 120, then 780 ms until the final caller receipt.
    checkBoundary(input, 900);
  }
});

test("a later assistant origin constrains even a caller retransmission", () => {
  // Capture 100 maps no earlier than case 120. A caller-only check allows
  // the tail to reach capture 920, but the common clock only allows 880.
  const input = fixture(-20);
  input.packets.push({ ...input.packets[0], arrivalMs: 880 });
  checkBoundary(input, 900);
});

test("bridge join bounds the first merged arrival before either WAV is projected", () => {
  const input = fixture(738);
  input.ari.bridgeJoinedMs = 40;
  checkBoundary(input, 900);
  input.media.caller.wav = input.media.assistant.wav;
  input.ari.bridgeJoinedMs++;
  assert.throws(() => buildTrackEvidence(input), {
    code: "arrival_span_exceeds_sip_window",
  });
});
