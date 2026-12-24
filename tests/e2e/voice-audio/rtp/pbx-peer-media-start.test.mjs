import assert from "node:assert/strict";
import test from "node:test";
import { checkMediaStart } from "./pbx-peer.mjs";
import { FRAME_BYTES } from "./pbx-scenarios.mjs";

const ID = "conn-1";
const greeting = (over = "") =>
  `MEDIA_START connection_id:${ID} channel:WebSocket/media-1 channel_id:1700000000.5 format:ulaw optimal_frame_size:${FRAME_BYTES} ptime:20 passthrough:false unbuffered:false${over}`;

test("accepts the pinned 22.12.0 greeting", () => {
  assert.doesNotThrow(() => checkMediaStart(greeting(), ID));
});

for (const [name, text] of [
  [
    "22.6.0 format",
    `MEDIA_START connection_id:${ID} channel:WebSocket/media-1 format:ulaw optimal_frame_size:${FRAME_BYTES} ptime:20`,
  ],
  ["missing field", greeting().replace(" unbuffered:false", "")],
  ["unknown field", greeting(" extra:1")],
  ["connection_id mismatch", greeting().replace(ID, "other")],
]) {
  test(`rejects ${name}`, () => {
    assert.throws(
      () => checkMediaStart(text, ID),
      /peer_unexpected_media_start/,
    );
  });
}
