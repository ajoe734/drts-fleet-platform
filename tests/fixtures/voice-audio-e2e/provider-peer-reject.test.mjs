import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  createRecogniser,
  startProviderPeer,
} from "../../e2e/voice-audio/faults/isolated/provider-peer.mjs";
import { audioTurns } from "./sources.mjs";
import { sha256, validateCorpus } from "./validate.mjs";

const here = new URL(".", import.meta.url);
const manifest = JSON.parse(
  readFileSync(new URL("manifest.json", here), "utf8"),
);
const ids = {
  request: "utt_b01_01",
  consent: "utt_b01_02",
  reject: "utt_c12_01",
  interruption: "utt_g05_02",
};
const load = (asset) => ({
  id: asset.turn_id,
  text: audioTurns.get(asset.case_id).get(asset.turn_id).content_or_event,
  ulaw: readFileSync(new URL(asset.transcoded.location, here)),
});

async function until(check) {
  for (let i = 0; i < 100; i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  throw new Error("provider_peer_response_timeout");
}

test("synthetic rejection is a pinned C12 recording, never a human recording", async () => {
  const { playbackAssets } = await validateCorpus(manifest);
  const entry = manifest.utterances.find((item) => item.turn_id === ids.reject);
  assert.equal(entry.case_id, "VA-C12");
  assert.equal(entry.source_type, "synthetic_tts");
  assert.equal(entry.rights.status, "synthetic_test_only");
  assert.equal(entry.rights.consent_evidence, null);
  assert.equal(
    entry.synthesis.input_sha256,
    sha256(audioTurns.get("VA-C12").get(ids.reject).content_or_event),
  );
  const asset = playbackAssets.find(
    (item) => item.utterance_id === entry.utterance_id,
  );
  assert.equal(sha256(load(asset).ulaw), entry.transcoded.sha256);
});

test("the actual loopback provider emits reject, confirm and unclear on their respective audio; no refusal confirms", async (t) => {
  const { playbackAssets } = await validateCorpus(manifest);
  const clips = [ids.request, ids.consent, ids.reject, ids.interruption].map(
    (id) => load(playbackAssets.find((asset) => asset.turn_id === id)),
  );
  const recognise = createRecogniser(clips);
  assert.equal(recognise(clips[2].ulaw).id, ids.reject);
  const notes = [];
  const peer = await startProviderPeer({
    port: 0,
    clips,
    script: { ...ids, stops: { pickup: "A", dropoff: "B" } },
    now: () => Date.now(),
    onNote: (note) => notes.push(note),
  });
  t.after(() => peer.close());
  // Use a real HTTP Upgrade: Node's browser-style WebSocket cannot set the
  // required Authorization header. Only the transport is handcrafted here.
  const socket = await new Promise((resolve, reject) => {
    const upgrade = request(peer.url.replace(/^ws:/u, "http:"), {
      headers: {
        authorization: "Bearer offline-test",
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        "sec-websocket-version": "13",
      },
    });
    upgrade.on("upgrade", (_reply, stream) => resolve(stream));
    upgrade.on("error", reject);
    upgrade.end();
  });
  t.after(() => socket.destroy());
  const send = (event) => {
    const body = Buffer.from(JSON.stringify(event));
    const mask = randomBytes(4);
    const wide = body.length >= 126;
    const header = Buffer.alloc(wide ? 8 : 6);
    header[0] = 0x81;
    header[1] = (wide ? 126 : body.length) | 0x80;
    if (wide) header.writeUInt16BE(body.length, 2);
    mask.copy(header, wide ? 4 : 2);
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
    socket.write(Buffer.concat([header, body]));
  };
  for (const [id, decision] of [
    [ids.reject, "reject"],
    [ids.consent, "confirm"],
    [ids.interruption, "unclear"],
  ]) {
    const before = notes.filter((note) => note.type === "called").length;
    const audio = clips.find((clip) => clip.id === id).ulaw;
    send({
      type: "response.create",
      response: {
        metadata: { confirmation_request_id: `confirmation_${before}` },
        input: [{ content: [{ audio: audio.toString("base64") }] }],
        instructions: `Answer the readback.\n${JSON.stringify({ proposal_ref: "prop_1" })}`,
      },
    });
    const call = await until(
      () => notes.filter((note) => note.type === "called")[before]?.call,
    );
    const judged = notes.filter((note) => note.type === "judged").at(-1);
    assert.equal(judged.clip, id);
    assert.equal(judged.decision, decision);
    assert.equal(call.name, "respond_to_confirmation");
    assert.deepEqual(call.args, { proposal_ref: "prop_1", decision });
  }
  const calls = notes
    .filter((note) => note.type === "called")
    .map(({ call }) => call.args.decision);
  assert.deepEqual(calls, ["reject", "confirm", "unclear"]);
  assert.equal(
    notes.filter(
      (note) => note.type === "called" && note.call.name === "prepare_booking",
    ).length,
    0,
  );
});
