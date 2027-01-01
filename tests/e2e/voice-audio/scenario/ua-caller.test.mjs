import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { executeCase } from "./execution.mjs";
import { indexPlaybackAssets } from "./timeline.mjs";
import { createUaCaller } from "./ua-caller.mjs";

// The real ua_caller.py runs here on a stand-in for the PJSUA2 library, which
// has no wheel in CI. run-isolated.sh covers the same path with the real one.

const PJSUA2 = String.raw`
import math, os, struct
from types import SimpleNamespace
from unittest.mock import MagicMock

PJMEDIA_TYPE_AUDIO, PJSUA_CALL_MEDIA_ACTIVE = 1, 1
PJSIP_INV_STATE_CONFIRMED, PJSIP_INV_STATE_DISCONNECTED = 5, 6
PJMEDIA_FRAME_TYPE_AUDIO, PJMEDIA_FORMAT_L16, PJMEDIA_SRTP_DISABLED, PJSIP_TRANSPORT_UDP = 1, 2, 0, 1
EpConfig = TransportConfig = AccountConfig = MediaFormatAudio = Account = MagicMock
CallOpParam = lambda *_: MagicMock()
Error = type("Error", (Exception,), {})
TONE = struct.pack("<160h", *(round(9000 * math.sin(math.pi * i / 10)) for i in range(160)))
# 2 clicks that are too short to be speech, then 1 s of assistant tone.
HEARD = [TONE] * 2 + [bytes(320)] * 5 + [TONE] * 50
calls, ports, sent = [], [], open(os.environ["FAKE_SENT"], "wb")

class Buffer:
    def __init__(self, data): self.data = data
    def assign_from_bytes(self, data): self.data = bytes(data)
    def copy_to_bytearray(self, target): target[:] = self.data

class AudioMediaPort:
    def createPort(self, *_): ports.append(self)
    def startTransmit(self, _): self.started = True

class Call:
    state, media = 1, []
    def __init__(self, _): calls.append(self)
    def makeCall(self, target, options):
        if "EXPECTED_TARGET" in os.environ:
            assert target == os.environ["EXPECTED_TARGET"]
        if os.environ.get("FAKE_FAILURE") == "call": raise Error()
        self.call_id_header = options.opt.customCallId
    def getInfo(self):
        return SimpleNamespace(state=self.state, lastStatusCode=200, callIdString=self.call_id_header, media=self.media)
    def getAudioMedia(self, _): return MagicMock()
    def isActive(self): return self.state != PJSIP_INV_STATE_DISCONNECTED
    def getStreamStat(self, _):
        packets = SimpleNamespace(pkt=1)
        return SimpleNamespace(rtcp=SimpleNamespace(txStat=packets, rxStat=packets))
    def hangup(self, _): self.state = PJSIP_INV_STATE_DISCONNECTED

class Endpoint:
    def __getattr__(self, _): return MagicMock()
    def libVersion(self): return SimpleNamespace(full="2.17")
    def codecEnum2(self): return [SimpleNamespace(codecId="PCMU/8000/1")]
    def libHandleEvents(self, _):
        call = calls[0]
        if call.state == 1:
            call.state = PJSIP_INV_STATE_CONFIRMED
            call.media = [SimpleNamespace(type=1, status=1)]
            call.onCallMediaState(None)
        call.onCallState(None)
        if call.isActive() and getattr(ports[0], "started", False):
            frame = SimpleNamespace(type=0, size=320, buf=Buffer(b""))
            ports[0].onFrameRequested(frame)
            sent.write(frame.buf.data)
            ports[0].onFrameReceived(SimpleNamespace(type=1, size=320, buf=Buffer(HEARD.pop(0) if HEARD else bytes(320))))
    def libDestroy(self): print("library noise", flush=True); sent.close()
`;

const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const { playbackAssets } = await validateCorpus(
  JSON.parse(readFileSync(new URL("manifest.json", assetRoot), "utf8")),
  { assetRoot },
);
const clipFor = (turnId, overlay = false) =>
  playbackAssets.find(
    (asset) =>
      asset.turn_id === turnId &&
      (asset.source_type === "noise_overlay") === overlay,
  );
const bytesOf = ({ transcoded }) =>
  readFileSync(new URL(transcoded.location, assetRoot));

function decode(ulaw) {
  return Array.from(ulaw, (byte) => {
    const code = ~byte & 255;
    const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
    return code & 128 ? 132 - magnitude : magnitude - 132;
  });
}

function start(
  t,
  { assets = playbackAssets, python, env = {}, ...options } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "ua-caller-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "library"));
  writeFileSync(join(directory, "library", "pjsua2.py"), PJSUA2);
  const wrapper = join(directory, "python");
  const variables = {
    PYTHONPATH: join(directory, "library"),
    FAKE_SENT: join(directory, "sent.pcm"),
    ...env,
  };
  writeFileSync(
    wrapper,
    `#!/bin/sh\n${Object.entries(variables)
      .map(([name, value]) => `export ${name}='${value}'`)
      .join("\n")}\n${python ?? 'exec python3 "$@"'}\n`,
  );
  chmodSync(wrapper, 0o700);
  const frames = [];
  const clock = createRunClock();
  const ua = createUaCaller({
    directory,
    playbackAssets: assets,
    assetRoot,
    clock,
    python: wrapper,
    ...options,
    onFrame(frame) {
      frames.push(frame);
      ua.onFrame?.(frame);
    },
  });
  const arrival = (type) =>
    new Promise((resolve) => {
      ua.onFrame = (frame) => frame.type === type && resolve(frame);
    });
  return { ua, frames, clock, directory, arrival };
}
const sentSamples = (directory) => {
  const bytes = readFileSync(join(directory, "sent.pcm"));
  return Array.from({ length: bytes.length / 2 }, (_, i) =>
    bytes.readInt16LE(i * 2),
  );
};
const find = (samples, clip) => {
  const first = clip.findIndex((value) => value !== 0);
  const start = samples.findIndex((value) => value !== 0) - first;
  return samples.slice(start, start + clip.length);
};

test("the caller reports what it heard and sends the clip mixed with its noise", async (t) => {
  const { ua, frames, clock, directory, arrival } = start(t);
  const spoke = arrival("speech_ended");
  ua.dial("call@test");
  await spoke;
  const speech = clipFor("utt_l01_01");
  const noise = clipFor("utt_l01_01", true);
  ua.play({
    transcoded_sha256: speech.transcoded.sha256,
    overlays: [{ transcoded_sha256: noise.transcoded.sha256 }],
  });
  await ua.spoken();
  ua.hangup();
  // The library writes to stdout on its way out. That must not reach us.
  assert.deepEqual(await ua.exited, { code: 0, stderr: "library noise\n" });
  assert.deepEqual(
    frames.map(({ type }) => type),
    [
      "calling",
      "answered",
      "rtp",
      "rtp",
      "speech_started",
      "speech_ended",
      "played",
      "ended",
      "closed",
    ],
  );
  assert.equal(frames[0].callId, "call@test");
  const [, , , , heard, ended, played] = frames;
  assert.equal(ended.id, heard.id);
  assert.equal(ended.audio.duration_ms, 1000);
  assert.ok(frames.slice(0, -1).every(({ atMs }) => atMs <= clock.now()));
  assert.ok(played.startedAtMs <= played.atMs);

  const [voice, hiss] = [speech, noise].map((item) => decode(bytesOf(item)));
  const mixed = voice.map((value, i) =>
    Math.max(-32768, Math.min(32767, value + hiss[i % hiss.length])),
  );
  assert.deepEqual(find(sentSamples(directory), mixed), mixed);
});

test("the C10 question leaves the caller as its registered PCMU and nothing else", async (t) => {
  const { ua, directory, arrival } = start(t);
  const spoke = arrival("speech_ended");
  ua.dial("call@test");
  await spoke;
  const question = clipFor("utt_c10_01");
  ua.play({ transcoded_sha256: question.transcoded.sha256, overlays: [] });
  await ua.spoken();
  ua.hangup();
  assert.equal((await ua.exited).code, 0);
  const voice = decode(bytesOf(question));
  assert.equal(voice.length, question.transcoded.frame_count);
  const sent = sentSamples(directory);
  assert.deepEqual(find(sent, voice), voice);
  // No other sound went out before or after it.
  const count = (samples) => samples.filter((value) => value !== 0).length;
  assert.equal(count(sent), count(voice));
});

test("with snapshots the caller also reports speech that is still going on", async (t) => {
  const { ua, frames, arrival } = start(t);
  const spoke = arrival("speech_ended");
  ua.dial("call@test", { snapshots: true });
  const { id, atMs, audio } = await spoke;
  ua.hangup();
  assert.equal((await ua.exited).code, 0);
  const pcm = ({ path }) => readFileSync(path).subarray(44);
  const started = frames.findIndex(({ type }) => type === "speech_started");
  const heard = frames.slice(started + 1, -3);
  assert.deepEqual(
    heard.map((frame) => [frame.type, frame.id, frame.audio.duration_ms]),
    [
      ["speech_heard", id, 500],
      ["speech_heard", id, 1000],
    ],
  );
  for (const frame of heard) {
    assert.ok(frame.atMs <= atMs);
    const part = pcm(frame.audio);
    assert.equal(part.length, frame.audio.duration_ms * 16);
    assert.deepEqual(part, pcm(audio).subarray(0, part.length));
    assert.equal(
      createHash("sha256").update(readFileSync(frame.audio.path)).digest("hex"),
      frame.audio.sha256,
    );
  }
});

test("the caller keeps a record of its own of what it reported on a call", async (t) => {
  const { ua } = start(t);
  assert.equal(ua.report(0), undefined);
  // A directory holds the recordings of one call, so the next one ends early.
  for (const [callId, last] of [
    ["one@test", "speech_ended"],
    ["two@test", "answered"],
  ]) {
    const said = [];
    const until = (type) =>
      new Promise((resolve) => {
        ua.onFrame = (frame) => {
          said.push(structuredClone(frame));
          if (frame.type === type) resolve();
          // Whoever gets a report may change it, and what is in it.
          if (frame.audio) frame.audio.sha256 = "0".repeat(64);
          frame.type = "something else";
        };
      });
    const told = until(last);
    ua.dial(callId);
    await told;
    assert.equal(said[0].callId, callId);
    for (let n = 0; n <= said.length; n++) {
      assert.deepEqual(ua.report(n), said[n]);
      if (said[n]) ua.report(n).type = "something else";
      assert.deepEqual(ua.report(n), said[n]);
    }
    const closed = until("closed");
    ua.hangup();
    await closed;
  }
});

test("a changed clip, an unknown clip and a failed call cannot be spoken", async (t) => {
  const clip = clipFor("utt_c04_01");
  const media = {
    transcoded_sha256: "0".repeat(64),
    overlays: [],
  };
  // The bytes on disk no longer match the digest that was approved.
  const changed = start(t, {
    assets: [
      { ...clip, transcoded: { ...clip.transcoded, sha256: "0".repeat(64) } },
    ],
  });
  const answered = changed.arrival("answered");
  changed.ua.dial("changed@test");
  await answered;
  changed.ua.play(media);
  await changed.ua.spoken();
  const exit = await changed.ua.exited;
  assert.equal(exit.code, 1);
  assert.match(exit.stderr, /clip does not match its SHA-256/u);
  assert.ok(sentSamples(changed.directory).every((value) => value === 0));

  const unknown = start(t);
  assert.throws(() => unknown.ua.play(media), /not in the validated corpus/u);

  const failed = start(t, { env: { FAKE_FAILURE: "call" } });
  failed.ua.dial("failed@test");
  assert.equal((await failed.ua.exited).code, 1);
  assert.deepEqual(failed.frames, [{ type: "closed" }]);
});

test("a caller that cannot start or speaks another format ends the case", async (t) => {
  for (const [python, reason] of [
    ["exit 3", "missing_event"],
    ["echo not-json; read _", "source_error"],
  ]) {
    const { ua, clock } = start(t, { python });
    const line = createCallSource({
      caseId: "VA-B01",
      playbackIndex: indexPlaybackAssets(playbackAssets),
      callId: "call@test",
      hashId: (domain, value) => `${domain}#${value}`,
      clock,
      ua,
    });
    ua.onFrame = line.observeUa;
    const result = await executeCase({
      caseId: "VA-B01",
      playbackIndex: indexPlaybackAssets(playbackAssets),
      callIdHash: line.callIdHash,
      source: line.source,
      send: line.send,
      clock,
      timeoutMs: 10_000,
    });
    assert.equal(result.reason, reason);
    assert.deepEqual(result.commands, []);
    ua.hangup();
  }
});

test("the run clock wakes once, at or after the deadline, and can be cancelled", async () => {
  const clock = createRunClock();
  const woken = [];
  const deadline = clock.now() + 15;
  await new Promise((resolve) => {
    clock.at(deadline, () => {
      woken.push(clock.now());
      resolve();
    });
    clock.at(deadline - 5, () => woken.push("cancelled"))();
  });
  assert.equal(woken.length, 1);
  assert.ok(woken[0] >= deadline);
  const us = Number(process.hrtime.bigint() / 1000n);
  assert.ok(Math.abs(clock.fromMonotonicUs(us) - clock.now()) <= 1);
});

test("slot and observer validation precede spawning the caller", () => {
  for (const callerSlot of [3, -1, 0.5, "1", true, null, 16004, NaN])
    assert.throws(
      () => createUaCaller({ callerSlot }),
      /invalid local caller slot/,
    );
  for (const bad of [
    { numberedLine: true },
    { numberedLine: 1, callerSlot: 1 },
    { onLifecycle: 1 },
  ])
    assert.throws(() => createUaCaller(bad), /invalid/);
});

for (const callerSlot of [0, 1, 2]) {
  test(
    "reports the UA clock and calls only loopback extension for slot " +
      callerSlot,
    { timeout: 5000 },
    async (t) => {
      const lifecycle = [];
      const suffix = callerSlot ? "-" + callerSlot : "";
      const { ua, clock, frames } = start(t, {
        callerSlot,
        numberedLine: !!callerSlot,
        env: {
          EXPECTED_TARGET: "sip:media-spike" + suffix + "@127.0.0.1:15060",
        },
        onLifecycle: (e) => lifecycle.push(e),
      });
      ua.onFrame = (f) => {
        if (f.type === "answered") ua.hangup();
      };
      ua.dial("slot@test");
      assert.equal((await ua.exited).code, 0);
      assert.deepEqual(
        lifecycle.map((e) => e.type),
        ["calling", "answered", "ended"],
      );
      assert.equal(lifecycle[0].call_id, "slot@test");
      assert.equal(lifecycle[1].status, 200);
      for (const { type, at_us } of lifecycle) {
        assert.ok(Number.isSafeInteger(at_us));
        assert.equal(
          clock.fromMonotonicUs(at_us),
          frames.find((f) => f.type === type).atMs,
        );
      }
    },
  );
}
