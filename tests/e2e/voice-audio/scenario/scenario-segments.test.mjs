import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  callerLines,
  callerSegments,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { fixtureFor } from "../evidence/format.mjs";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { executeCase } from "./execution.mjs";
import { formalReply } from "./formal-wire.mjs";
import { scenariosOf } from "./scenario-segments.mjs";
import {
  compileCase,
  compileCasePlan,
  indexPlaybackAssets,
} from "./timeline.mjs";
import { createUaCaller } from "./ua-caller.mjs";
import {
  detectForbiddenInjections,
  executeAndVerifyCase,
  verifyScenarioRun,
} from "./verification.mjs";

// Offline only. The registered recordings go through the real createCallSource,
// createUaCaller and ua_caller.py. The telephone library, the PBX, the provider
// and the API replies are stand-ins, so nothing below proves a hosted call.

const assetRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const manifest = JSON.parse(
  readFileSync(new URL("manifest.json", assetRoot), "utf8"),
);
const { playbackAssets } = await validateCorpus(manifest, { assetRoot });
const realIndex = indexPlaybackAssets(playbackAssets);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const B05 = "VA-B05";
const G03 = "VA-G03";
const FREE = "inside_free_window";
const LATE = "late_cancel_brand_b";
const REAR = "separate_rear_entrance_case";
const ORDER = "order-of-this-call";
const CALLS = [
  [B05, FREE],
  [B05, LATE],
  [B05, "waiver"],
  [G03, "not_entrance"],
  [G03, REAR],
];
/** The registered recording of one part, found by its labels only. */
const clipOf = (turnId, role) => {
  const found = playbackAssets.filter(
    ({ turn_id, segment }) => turn_id === turnId && segment?.role === role,
  );
  assert.equal(found.length, 1, `${turnId} ${role}`);
  return found[0];
};
const ASK = "fee_question_no_commit";
const ANSWER = "after_verified_playout";
const SPOKEN = {
  [FREE]: [clipOf("utt_b05_01", ASK), clipOf("utt_b05_01", ANSWER)],
  [LATE]: [clipOf("utt_b05_02", ASK), clipOf("utt_b05_02", ANSWER)],
  waiver: [clipOf("utt_b05_03")],
  not_entrance: [clipOf("utt_g03_01", "caller")],
  [REAR]: [clipOf("utt_g03_01", REAR)],
};

// ---- Which calls a case describes ------------------------------------------

test("the calls come from the case row, and cover each caller turn once", () => {
  assert.deepEqual(
    [B05, G03].flatMap((id) =>
      scenariosOf(fixtureFor(id)).ids.map((name) => [id, name]),
    ),
    CALLS,
  );
  // Exactly these parts, so no row can be dropped, added or moved unseen.
  assert.deepEqual(
    CALLS.map(([id, name]) => [
      name,
      ...scenariosOf(fixtureFor(id))
        .partsOf.get(name)
        .map(({ turnId, role, release }) => [turnId, role, release]),
    ]),
    [
      [
        FREE,
        ["utt_b05_01", ASK, null],
        ["utt_b05_01", ANSWER, "cancellation_readback"],
      ],
      [
        LATE,
        ["utt_b05_02", ASK, null],
        ["utt_b05_02", ANSWER, "cancellation_readback"],
      ],
      ["waiver", ["utt_b05_03", null, null]],
      ["not_entrance", ["utt_g03_01", "caller", null]],
      [REAR, ["utt_g03_01", REAR, null]],
    ],
  );
  assert.equal(scenariosOf(fixtureFor("VA-B01")), null);
  // A second call without its recording keeps the one existing path.
  assert.equal(scenariosOf(fixtureFor("VA-G09")), null);
});

test("each call plans its own recordings and keeps every event of the case", () => {
  for (const [id, scenario] of CALLS) {
    const plan = compileCase(id, realIndex, { scenario });
    assert.deepEqual(plan.gaps, []);
    assert.equal(plan.scenario, scenario);
    assert.deepEqual(
      plan.media_plan.map(({ original_sha256, transcoded_sha256 }) => [
        original_sha256,
        transcoded_sha256,
      ]),
      SPOKEN[scenario].map(({ original, transcoded }) => [
        original.sha256,
        transcoded.sha256,
      ]),
    );
    assert.deepEqual(
      plan.steps.map(({ event_ref }) => event_ref).filter(Boolean),
      id === G03 ? ["evt_g03_refine", "evt_g03_stale"] : [],
    );
    // What goes to the caller side has no label of the call or of the line.
    for (const media of plan.media_plan)
      assert.deepEqual(Object.keys(media).sort(), [
        "barge_in_offset_ms",
        "original_sha256",
        "overlays",
        "partition",
        "source_type",
        "step",
        "transcoded_sha256",
        "turn_id",
        "utterance_id",
      ]);
  }
});

test("a call is never guessed, borrowed or made from incomplete recordings", () => {
  for (const [id, ids] of [
    [B05, [FREE, LATE, "waiver"]],
    [G03, ["not_entrance", REAR]],
  ]) {
    const plan = compileCase(id, realIndex);
    assert.deepEqual(plan.gaps, [
      { reason: "scenario_required", scenarios: ids },
    ]);
    assert.deepEqual(plan.media_plan, []);
    assert.equal(plan.steps.length, 3);
  }
  for (const [id, scenario] of [
    [B05, REAR],
    [G03, FREE],
    [B05, "utt_b05_01"],
    [B05, ""],
    [B05, null],
    ["VA-B01", "waiver"],
  ]) {
    const plan = compileCase(id, realIndex, { scenario });
    assert.deepEqual(plan.gaps, [{ reason: "unknown_scenario" }]);
    assert.deepEqual(plan.steps, []);
  }

  const without = (...left) =>
    indexPlaybackAssets(
      playbackAssets.filter((asset) => !left.includes(asset)),
    );
  const [ask, answer] = SPOKEN[FREE];
  for (const [missing, role] of [
    [ask, ASK],
    [answer, ANSWER],
  ])
    assert.deepEqual(
      compileCase(B05, without(missing), { scenario: FREE }).gaps,
      [
        {
          step: 1,
          turn_id: "utt_b05_01",
          role,
          reason: "no_playback_asset_for_case_turn",
        },
      ],
    );
  // An unlabelled recording, the same words of another call, another role and
  // a second recording of the part are all refused.
  for (const [stand, reason] of [
    [[{ ...answer, segment: undefined }], "no_playback_asset_for_case_turn"],
    [[SPOKEN[LATE][1]], "no_playback_asset_for_case_turn"],
    [
      [{ ...answer, segment: { ...answer.segment, role: "caller" } }],
      "no_playback_asset_for_case_turn",
    ],
    [
      [answer, { ...answer, utterance_id: "utt_again" }],
      "ambiguous_segment_material",
    ],
  ]) {
    const index = indexPlaybackAssets([
      ...playbackAssets.filter((asset) => asset !== answer),
      ...stand,
    ]);
    const plan = compileCase(B05, index, { scenario: FREE });
    assert.deepEqual(
      plan.gaps.map((gap) => [gap.role, gap.reason]),
      [[ANSWER, reason]],
    );
  }
});

test("a changed script or an uncovered turn makes the case unusable", () => {
  for (const edit of [
    (steps) => (steps[0].content_or_event += "。"),
    (steps) => (steps[0].step = 9),
    (steps) =>
      steps.push({ ...steps[2], step: 4, source_utterance_ref: "utt_b05_04" }),
  ]) {
    const row = structuredClone(fixtureFor(B05));
    edit(row.reproducible_inputs.turns_or_steps);
    for (const scenario of [undefined, FREE, LATE, "waiver"])
      assert.deepEqual(compileCasePlan(row, realIndex, { scenario }).gaps, [
        { reason: "scenario_script_changed" },
      ]);
  }
  for (const [segments, lines] of [
    [callerSegments.filter(({ step }) => step !== 2), callerLines],
    [callerSegments, []],
  ])
    assert.equal(
      scenariosOf(fixtureFor(B05), { segments, lines }).covered,
      false,
    );
});

// ---- One whole call on a stand-in telephone library -------------------------

// It plays the assistant recordings that the test puts in its directory, keeps
// every sample the caller sent and every command the caller process received.
const PJSUA2 = String.raw`
import os, sys, time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

PJMEDIA_TYPE_AUDIO, PJSUA_CALL_MEDIA_ACTIVE = 1, 1
PJSIP_INV_STATE_CONFIRMED, PJSIP_INV_STATE_DISCONNECTED = 5, 6
PJMEDIA_FRAME_TYPE_AUDIO, PJMEDIA_FORMAT_L16, PJMEDIA_SRTP_DISABLED, PJSIP_TRANSPORT_UDP = 1, 2, 0, 1
EpConfig = TransportConfig = AccountConfig = MediaFormatAudio = Account = MagicMock
CallOpParam = lambda *_: MagicMock()
Error = type("Error", (Exception,), {})
line = Path(os.environ["FAKE_LINE"])
calls, ports, heard, spoken = [], [], [], 0
sent = open(line / "sent.pcm", "wb")

class Commands:
    def __init__(self, stream): self.stream = stream
    def __iter__(self):
        with open(line / "commands.jsonl", "w") as log:
            for command in self.stream:
                log.write(command); log.flush()
                yield command
sys.stdin = Commands(sys.stdin)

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
    def makeCall(self, target, options): self.call_id_header = options.opt.customCallId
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
        global heard, spoken
        call = calls[0]
        if call.state == 1:
            call.state = PJSIP_INV_STATE_CONFIRMED
            call.media = [SimpleNamespace(type=1, status=1)]
            call.onCallMediaState(None)
        call.onCallState(None)
        time.sleep(0.0002)
        if not call.isActive() or not getattr(ports[0], "started", False): return
        # Nothing gets through while the line is held.
        if (line / "held").exists(): return
        frame = SimpleNamespace(type=0, size=320, buf=Buffer(b""))
        ports[0].onFrameRequested(frame)
        sent.write(frame.buf.data)
        following = line / f"assistant-{spoken + 1}.pcm"
        if not heard and following.exists():
            pcm = following.read_bytes()
            heard = [pcm[i:i + 320] for i in range(0, len(pcm), 320)]
            spoken += 1
        ports[0].onFrameReceived(SimpleNamespace(type=1, size=320, buf=Buffer(heard.pop(0) if heard else bytes(320))))
    def libDestroy(self): sent.close()
`;

const FRAME = 160;
/** A recording that stands for exactly these words, and for no others. */
function pcmOf(text) {
  const [shift, ...bits] = createHash("sha256").update(text).digest();
  const pcm = Buffer.alloc((Array.from(text).length + 5) * FRAME * 2);
  for (let i = 0; i < pcm.length / 2; i++) {
    const loud = 3000 + 20 * bits[Math.floor(i / FRAME) % bits.length];
    const phase = Math.floor(i / (4 + (shift % 8))) % 2;
    pcm.writeInt16LE(phase ? loud : -loud, i * 2);
  }
  return pcm;
}
const samplesOf = (pcm) =>
  Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2));
/** The registered PCMU bytes, decoded as the caller decodes them. */
const pcmuOf = ({ transcoded }) =>
  Array.from(readFileSync(new URL(transcoded.location, assetRoot)), (byte) => {
    const code = ~byte & 255;
    const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
    return code & 128 ? 132 - magnitude : magnitude - 132;
  });
const registered = playbackAssets
  .filter(({ source_type }) => source_type === "synthetic_tts")
  .map((asset) => {
    const pcm = pcmuOf(asset);
    return { asset, pcm, lead: pcm.findIndex((value) => value !== 0) };
  });
/** Splits what the caller sent at each registered clip, in order. */
function clipsIn(samples) {
  const found = [];
  let at = samples.findIndex((value) => value !== 0);
  while (at >= 0) {
    const match = registered.find(({ pcm, lead }) =>
      pcm.every((value, i) => value === samples[at - lead + i]),
    );
    if (!match) return [...found, `unknown at ${at}`];
    found.push(match.asset.original.location);
    const end = at - match.lead + match.pcm.length;
    const next = samples.slice(end).findIndex((value) => value !== 0);
    at = next < 0 ? -1 : end + next;
  }
  return found;
}
const locations = (...assets) =>
  assets.map(({ original }) => original.location);

const GREETING = "您好，請問需要什麼服務？";
const CALL = "scenario-call@127.0.0.1";
const CHANNEL = "1766480000.1";
const SESSION = "voice-session-1";
const LINE = "https://api.test/api/callcenter/voice";
const hashId = (domain, value) => `${domain}#${value}`;
const FEES = { [FREE]: 0, [LATE]: 100, waiver: 0 };
const termsOf = (fee) =>
  fee > 0
    ? `依該產品取消條款，取消費用為 ${fee} 元。`
    : "依目前訂單階段與產品政策，本次取消免收手續費。";
const readbackOf = (note) => `請確認是否取消訂單 ${ORDER}：${note}`;

/** One call, from dialling to the end of the caller process. */
async function call(t, caseId, scenario, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "scenario-call-"));
  mkdirSync(join(directory, "library"));
  writeFileSync(join(directory, "library", "pjsua2.py"), PJSUA2);
  const python = join(directory, "python");
  writeFileSync(
    python,
    `#!/bin/sh\nexport PYTHONDONTWRITEBYTECODE=1 PYTHONPATH='${directory}/library' FAKE_LINE='${directory}'\nexec python3 "$@"\n`,
    { mode: 0o700 },
  );
  const clock = createRunClock();
  const controller = new AbortController();
  const frames = [];
  const waiting = [];
  const assets = options.assets ?? playbackAssets;
  let line;
  let dialed = false;
  const ua = createUaCaller({
    directory,
    playbackAssets: assets,
    assetRoot,
    clock,
    python,
    onFrame(frame) {
      frames.push(frame);
      line.observeUa(frame);
      for (const check of waiting.splice(0)) check();
    },
  });
  const index = indexPlaybackAssets(options.planned ?? assets);
  line = createCallSource({
    caseId,
    scenario,
    playbackIndex: index,
    callId: CALL,
    hashId,
    clock,
    ua: {
      ...ua,
      dial(...input) {
        dialed = true;
        ua.dial(...input);
      },
      play(media) {
        options.beforePlay?.(h, media);
        ua.play(media);
      },
    },
    selectTurn: ({ audio }) => ({
      turnId: readFileSync(audio.path).subarray(44).equals(pcmOf(GREETING))
        ? SPOKEN[scenario ?? FREE][0].turn_id
        : null,
      reason: "test transcript",
    }),
    readReceipt: async ({ operationRef }) => ({
      operationRef,
      receiptId: `receipt-of-${operationRef}`,
    }),
    cancellation: {
      bookingRef: ORDER,
      // Compares the recordings the caller really heard, sample by sample.
      hearsReadback: options.slowCheck
        ? () => h.judged.promise
        : ({ audio, readback }) =>
            Buffer.concat(
              audio.map(({ path }) => readFileSync(path).subarray(44)),
            ).includes(pcmOf(readback)),
    },
    ...options.source,
  });
  const execution = {
    caseId,
    scenario,
    playbackIndex: index,
    callIdHash: line.callIdHash,
    source: line.source,
    send: line.send,
    clock,
    timeoutMs: 20_000,
    signal: controller.signal,
    ...options.execution,
  };
  const done = (options.run ?? executeCase)(execution);

  /** `meanwhile` runs after the API got the request and before it replies. */
  const post = async (path, body, data, meanwhile) => {
    const api = line.observeFetch(async () => {
      await meanwhile?.();
      return formalReply(data);
    });
    await api(`${LINE}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  };
  const provider = (event_type, fields) =>
    line.observeProvider({ event_type, provider: "openai", ...fields });
  let requests = 0;
  let spoken = 0;
  const h = {
    line,
    ua,
    clock,
    controller,
    done,
    judged: Promise.withResolvers(),
    dialed: () => dialed,
    /** Every promise of the adapter and the executor has run by then. */
    async settle() {
      for (let i = 0; i < 5; i++) await new Promise(setImmediate);
    },
    /** Fails, and does not hang, when the call never gets that far. */
    async until(ready) {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        for (const check of waiting.splice(0)) check();
      }, 20_000).unref();
      while (!ready()) {
        assert.equal(late, false, "the call never got that far");
        await new Promise((resolve) => waiting.push(resolve));
      }
      clearTimeout(timer);
      await h.settle();
    },
    count: (type) => frames.filter((frame) => frame.type === type).length,
    hold: () => writeFileSync(join(directory, "held"), ""),
    release: () => rmSync(join(directory, "held")),
    /** The assistant says this, and the caller has heard the end of it. */
    async assistant(...parts) {
      const pause = Buffer.alloc(40 * FRAME * 2);
      const ended = h.count("speech_ended") + parts.length;
      const file = join(directory, `assistant-${++spoken}.pcm`);
      writeFileSync(
        `${file}.part`,
        Buffer.concat(
          parts.flatMap((part) => [
            Buffer.isBuffer(part) ? part : pcmOf(part),
            pause,
          ]),
        ),
      );
      renameSync(`${file}.part`, file);
      await h.until(() => h.count("speech_ended") === ended);
    },
    played: (count) => h.until(() => h.count("played") === count),
    async tool(name, args, data, { wire = {}, meanwhile, ...result } = {}) {
      const id = `wire-${++requests}`;
      provider("arguments_complete", {
        call_id_sha256: sha256(id),
        tool_name: name,
        connection_sha256: "connection-1",
        ...wire,
      });
      await post(
        `sessions/${SESSION}/tool-executions`,
        {
          toolCall: { name, args },
          trustedContext: {
            voiceSessionId: SESSION,
            providerCallId: id,
            providerConnectionGeneration: 1,
          },
        },
        { tool: name, outcome: "ok", data, ...result },
        meanwhile,
      );
      await h.settle();
    },
    /** `prepare_booking_cancellation`, with the fee this order really has. */
    prepare(ref, { fee = FEES[scenario] ?? 0, ...change } = {}, extra) {
      const note = termsOf(fee);
      return h.tool(
        "prepare_booking_cancellation",
        { booking_ref: ORDER },
        {
          task_ref: `task-${ref}`,
          operation_ref: `operation-${ref}`,
          proposal_ref: ref,
          effect: "cancel_booking",
          booking_ref: ORDER,
          fee_minor: fee,
          fee_known: true,
          currency: "TWD",
          policy_note: note,
          authoritative_readback: readbackOf(note),
          expires_at: new Date(Date.now() + 180_000).toISOString(),
          ...change,
        },
        extra,
      );
    },
    present(
      ref,
      { fee = FEES[scenario] ?? 0, ttlMs = 60_000, ...change } = {},
      extra,
    ) {
      return h.tool(
        "present_confirmation",
        { proposal_ref: ref },
        {
          confirmation_id: `confirmation-${ref}`,
          readback_playback_id: `readback-${ref}`,
          proposal_ref: ref,
          proposal_version: 1,
          effect: "cancel_booking",
          authoritative_readback: readbackOf(termsOf(fee)),
          expires_at: new Date(Date.now() + ttlMs).toISOString(),
          ...change,
        },
        extra,
      );
    },
    async arm(ref, playbackGeneration = 1) {
      await post(
        `sessions/${SESSION}/confirmations/confirmation-${ref}/readback-completed`,
        { playbackSequence: 9, playbackGeneration },
        { armed: true, playbackSequence: 9, playbackGeneration },
      );
      await h.settle();
    },
    decide: (ref, decision) =>
      h.tool(
        "respond_to_confirmation",
        { proposal_ref: ref, decision },
        {
          operation_ref: `operation-${ref}`,
          effect: "cancel_booking",
          receipt_status: "succeeded",
        },
      ),
    readbackText: (fee = FEES[scenario] ?? 0) => readbackOf(termsOf(fee)),
    async connect(connection_sha256) {
      provider("provider_connected", { connection_sha256 });
      await h.settle();
    },
    /** Until the caller has asked, and the whole question was played. */
    async asked() {
      await h.settle();
      assert.equal(dialed, true, "nobody was dialled");
      await h.until(() => h.count("rtp") === 2);
      const channel = { id: CHANNEL };
      for (const message of [
        { type: "StasisStart", channel: { ...channel, protocol_id: CALL } },
        { type: "ChannelEnteredBridge", channel, bridge: { id: "bridge-1" } },
      ])
        line.observeAri(JSON.stringify(message));
      await post(
        "pbx/admissions",
        { providerCallId: CHANNEL },
        { sessionId: SESSION, epoch: 1, expiresIn: 60 },
      );
      await h.connect("connection-1");
      await h.assistant(GREETING);
    },
    /** Ends the call, and says what the caller process sent and received. */
    async left() {
      if (!dialed) return { clips: [], commands: "", exit: null };
      ua.hangup();
      const exit = await ua.exited;
      const read = (name) =>
        existsSync(join(directory, name))
          ? readFileSync(join(directory, name))
          : Buffer.alloc(0);
      return {
        exit,
        clips: clipsIn(samplesOf(read("sent.pcm"))),
        commands: read("commands.jsonl").toString("utf8"),
      };
    },
  };
  t.after(async () => {
    if (dialed) {
      ua.hangup();
      await ua.exited;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return h;
}

/** The two parts of B05 A or B as they should go, up to the caller's answer. */
async function offered(h, ref = "p1") {
  await h.asked();
  await h.played(1);
  await h.prepare(ref);
  await h.present(ref);
  await h.assistant(h.readbackText());
}

/** The readback with more words after it, so a test can act while it plays. */
const longReadback = (h) =>
  Buffer.concat([pcmOf(h.readbackText()), ...Array(9).fill(pcmOf("請問？"))]);

const LABELS = [
  ...callerSegments.flatMap(({ scenario, role }) => [scenario, role]),
  ...["scenario", "role", "segment", "release", "expected", "semantic"],
].filter((label) => label !== "caller");
/** The caller process only ever gets approved clip files and their hashes. */
function assertUnlabelled(commands) {
  const lines = commands.trim().split("\n");
  assert.deepEqual(JSON.parse(lines.pop()), { type: "hangup" });
  assert.ok(lines.length > 0);
  for (const command of lines) {
    const { type, path, ...rest } = JSON.parse(command);
    assert.equal(type, "play");
    assert.deepEqual(Object.keys(rest).sort(), ["overlays", "sha256"]);
    assert.ok(path.endsWith(".ulaw"));
    for (const label of LABELS)
      assert.equal(command.includes(label), false, label);
  }
}

for (const scenario of [FREE, LATE])
  test(`B05 ${scenario}: the answer follows the readback of the measured fee, once`, async (t) => {
    const h = await call(t, B05, scenario);
    await offered(h);
    assert.equal(h.line.diagnostics().played.length, 1);
    await h.arm("p1");
    await h.played(2);
    const result = await h.done;
    assert.equal(result.reason, "steps_complete");
    assert.equal(result.scenario, scenario);
    await h.decide("p1", "confirm");
    const { clips, commands, exit } = await h.left();
    assert.equal(exit.code, 0);
    assert.deepEqual(clips, locations(...SPOKEN[scenario]));
    assertUnlabelled(commands);

    const events = h.line.recording();
    const quote = events.find((event) => event.cancellationQuote);
    assert.deepEqual(quote.cancellationQuote, {
      proposalIdHash: "proposal#p1",
      bookingIdHash: `booking#${ORDER}`,
      feeMinor: FEES[scenario],
      currency: "TWD",
    });
    const [question, answer] = result.commands;
    const shown = events.find(({ type }) => type === "proposal_presented");
    assert.equal(shown.effect, "cancel_booking");
    assert.equal(shown.feeMinor, FEES[scenario]);
    assert.ok(question.atMs < quote.atMs && quote.atMs <= shown.atMs);
    assert.ok(shown.atMs <= answer.atMs);
    assert.equal(answer.playbackIdHash, shown.playbackIdHash);
    assert.deepEqual(h.line.diagnostics().quoteRefusals, []);

    // The run stopped at the answer. The recording goes on to the receipt.
    const verify = (recording, scenarioRun) =>
      verifyScenarioRun({
        caseId: B05,
        callIdHash: h.line.callIdHash,
        events: recording,
        scenarioRun,
      });
    const verified = verify(events, result);
    assert.deepEqual(verified.scenario, { scenario, reasons: [] });
    assert.deepEqual(verified.reasons, []);
    assert.deepEqual(
      events.filter(({ type }) => type === "receipt_committed").length,
      1,
    );
    // The same call with the other fee, or judged as another call, fails.
    const other = structuredClone(events);
    other.find((event) => event.cancellationQuote).cancellationQuote.feeMinor =
      scenario === FREE ? 100 : 0;
    const swapped = { ...result, scenario: scenario === FREE ? LATE : FREE };
    for (const [recording, run, reason] of [
      [other, result, "scenario_fee_mismatch"],
      [events, swapped, "scenario_fee_mismatch"],
      [events, undefined, "scenario_required"],
      [events, { ...result, scenario: REAR }, "unknown_scenario"],
    ])
      assert.deepEqual(verify(recording, run).reasons, [reason]);
  });

test("a readback heard in two stretches still counts, a filler before it does not matter", async (t) => {
  const h = await call(t, B05, LATE);
  await h.asked();
  await h.played(1);
  await h.prepare("p1");
  await h.assistant("我幫您查詢。");
  await h.present("p1");
  const pcm = pcmOf(h.readbackText());
  const cut = 20 * FRAME * 2;
  await h.assistant(pcm.subarray(0, cut), pcm.subarray(cut));
  await h.arm("p1");
  await h.played(2);
  assert.equal((await h.done).reason, "steps_complete");
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[LATE]));
});

test("the answer waits until the assistant has stopped talking", async (t) => {
  const h = await call(t, B05, FREE, {
    beforePlay: (h, media) =>
      assert.equal(
        h.count("speech_ended"),
        media.utterance_id === SPOKEN[FREE][1].utterance_id ? 2 : 1,
      ),
  });
  await h.asked();
  await h.played(1);
  await h.prepare("p1");
  await h.present("p1");
  const said = h.assistant(longReadback(h));
  await h.until(() => h.count("speech_started") === 2);
  h.hold();
  // The API completes the readback while the caller still hears the assistant.
  await h.arm("p1");
  assert.equal(h.count("speech_ended"), 1);
  h.release();
  await said;
  await h.played(2);
  assert.equal((await h.done).reason, "steps_complete");
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});

test("B05 waiver only asks. Even a complete readback gets no answer", async (t) => {
  const h = await call(t, B05, "waiver");
  await offered(h);
  const result = await h.done;
  assert.equal(result.reason, "steps_complete");
  await h.arm("p1");
  await h.assistant("請問要取消嗎？");
  const { clips, commands } = await h.left();
  assert.deepEqual(clips, locations(...SPOKEN.waiver));
  assertUnlabelled(commands);
  const verify = (events) =>
    verifyScenarioRun({
      caseId: B05,
      callIdHash: h.line.callIdHash,
      scenarioRun: result,
      events,
    });
  const events = h.line.recording();
  const checked = verify(events);
  assert.deepEqual(checked.scenario.reasons, []);
  // The original case still expects a decision, which this call never has.
  assert.deepEqual(checked.reasons, ["missing_expected_tool"]);
  // An assistant that cancels without being told to is a finding.
  await h.decide("p1", "confirm");
  assert.deepEqual(verify(h.line.recording()).scenario.reasons, [
    "scenario_change_without_answer",
  ]);
});

for (const scenario of ["not_entrance", REAR])
  test(`G03 ${scenario} plays its own sentence and reports what was not observed`, async (t) => {
    const h = await call(t, G03, scenario);
    await h.asked();
    await h.played(1);
    const result = await h.done;
    const { clips, commands, exit } = await h.left();
    assert.equal(exit.code, 0);
    assert.deepEqual(clips, locations(...SPOKEN[scenario]));
    assertUnlabelled(commands);
    assert.equal(result.reason, "unsupported_event_ref");
    assert.deepEqual(result.gaps, [
      { reason: result.reason, step: 2, event_ref: "evt_g03_refine" },
      { reason: result.reason, step: 3, event_ref: "evt_g03_stale" },
    ]);
    const { reasons, scenario: checked } = verifyScenarioRun({
      caseId: G03,
      callIdHash: h.line.callIdHash,
      executionResult: result,
      events: h.line.recording(),
    });
    assert.deepEqual(checked, { scenario, reasons: [] });
    assert.ok(reasons.includes("missing_expected_tool"));
  });

test("the wrapper that also verifies keeps the call it was given", async (t) => {
  const h = await call(t, G03, REAR, { run: executeAndVerifyCase });
  await h.asked();
  await h.played(1);
  const { execution, verification } = await h.done;
  assert.equal(execution.reason, "unsupported_event_ref");
  assert.deepEqual(verification.scenario, { scenario: REAR, reasons: [] });
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[REAR]));
});

// ---- Everything that must keep a clip off the line --------------------------

test("without a call, with an unknown one or with another one nobody is dialled", async (t) => {
  const [free] = SPOKEN[FREE];
  const relabelled = (change) =>
    playbackAssets.map((asset) =>
      asset === free
        ? { ...asset, segment: { ...asset.segment, ...change } }
        : asset,
    );
  for (const [caseId, scenario, options, reason] of [
    [B05, undefined, {}, "scenario_required"],
    [G03, undefined, {}, "scenario_required"],
    [B05, REAR, {}, "unknown_scenario"],
    // The source was set up for one call and the executor for another.
    [B05, FREE, { execution: { scenario: LATE } }, "scenario_mismatch"],
    [
      G03,
      REAR,
      { execution: { scenario: "not_entrance" } },
      "scenario_mismatch",
    ],
    [B05, FREE, { execution: { scenario: undefined } }, "scenario_required"],
    [
      B05,
      FREE,
      { assets: playbackAssets.filter((asset) => asset !== SPOKEN[FREE][1]) },
      "missing_material",
    ],
    [B05, FREE, { assets: relabelled({ role: "caller" }) }, "missing_material"],
    [B05, FREE, { assets: relabelled({ scenario: LATE }) }, "missing_material"],
  ]) {
    const h = await call(t, caseId, scenario, options);
    const result = await h.done;
    assert.equal(result.reason, reason);
    assert.deepEqual(result.commands, []);
    assert.equal(h.dialed(), false);
  }
});

/**
 * Runs `walk` on a B05 A call and checks that only the question ever left the
 * caller. `refusals` are the offers that the source did not take, in order.
 */
const keepsSilent = (
  name,
  walk,
  { reason = "call_ended", refusals = [], ...options } = {},
) =>
  test(`no answer is played: ${name}`, async (t) => {
    const h = await call(t, B05, FREE, options);
    await walk(h);
    await h.settle();
    const { clips, commands } = await h.left();
    await h.settle();
    const result = await h.done;
    // One command, even if the call ended before a second clip was audible.
    assert.equal(commands.match(/"play"/gu).length, 1);
    assert.deepEqual(clips, locations(SPOKEN[FREE][0]));
    assert.equal(result.reason, reason);
    assert.equal(result.commands.length, 1);
    const { quoteRefusals, missing } = h.line.diagnostics();
    assert.deepEqual(quoteRefusals, refusals);
    assert.deepEqual(missing, options.missing ?? []);
  });
/** The question, one offer and what the caller hears of it, then the API. */
const heardThen =
  ({ prepare = {}, extra, present = {}, readback }) =>
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare("p1", prepare, extra);
    await h.present("p1", present);
    await h.assistant(readback ?? h.readbackText());
    await h.arm("p1");
  };
const pinned = { bookingRef: ORDER };
/** The executor may have stopped by now. The source has to refuse by itself. */
const forceAnswer = async (h) => {
  await h.settle();
  h.line.send(play(h, B05, FREE, 1));
};

keepsSilent(
  "the readback was heard, but the API has not completed it",
  offered,
);
for (const [name, heard] of [
  [
    "only the start of the readback was heard",
    (h) => pcmOf(h.readbackText()).subarray(0, 30 * FRAME * 2),
  ],
  ["the readback that was heard names another fee", (h) => h.readbackText(100)],
])
  keepsSilent(name, async (h) => heardThen({ readback: heard(h) })(h), {
    refusals: ["readback_not_heard"],
  });
keepsSilent(
  "the question had not been played to its end when the offer was made",
  async (h) => {
    await h.asked();
    await h.prepare("p1");
    h.release();
    await h.played(1);
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
  {
    beforePlay: (h) => h.hold(),
    refusals: ["question_not_played", "other_offer_presented"],
  },
);

for (const [name, change, refusals] of [
  [
    "the offer is for an order of another call",
    { prepare: { booking_ref: "order-of-another-call" } },
    ["other_booking", "other_offer_presented"],
  ],
  [
    "the offer came from another provider session",
    { extra: { wire: { connection_sha256: "connection-2" } } },
    ["other_session", "other_offer_presented"],
  ],
  [
    "the offer was refused",
    { extra: { outcome: "failed" } },
    ["not_prepared", "other_offer_presented"],
  ],
  [
    "the offer would do something else",
    { prepare: { effect: "change_booking" } },
    ["unexpected_reply", "other_offer_presented"],
  ],
  [
    "the offer also prepares another order",
    { prepare: { replacement_proposal_ref: "p2" } },
    ["unexpected_reply", "other_offer_presented"],
  ],
  [
    "its readback leaves out the terms",
    { prepare: { authoritative_readback: readbackOf("") } },
    ["readback_without_terms", "other_offer_presented"],
  ],
  [
    "the confirmation is for another offer",
    { present: { proposal_ref: "p0" } },
    ["other_offer_presented"],
  ],
  [
    "the confirmation would do something else",
    { present: { effect: "create_booking" } },
    ["other_offer_presented"],
  ],
  [
    "the confirmation reads back other terms",
    { present: { fee: 100 } },
    ["other_offer_presented"],
  ],
])
  keepsSilent(name, heardThen(change), { refusals });

keepsSilent(
  "the fee of the offer is not known",
  heardThen({ prepare: { fee_known: false, fee_minor: null } }),
  { reason: "fee_not_measured" },
);
keepsSilent(
  "the offer had expired when its readback was completed",
  heardThen({ present: { ttlMs: -1 } }),
);
keepsSilent(
  "the offer expired while the readback was being checked",
  async (h) => {
    await heardThen({ present: { ttlMs: 2500 } })(h);
    await h.done;
    h.judged.resolve(true);
    await forceAnswer(h);
  },
  { slowCheck: true, reason: "expired_proposal" },
);
keepsSilent(
  "the assistant went on while the readback was being checked",
  async (h) => {
    await heardThen({})(h);
    await h.assistant("還有一件事。");
    h.judged.resolve(true);
    await forceAnswer(h);
  },
  { slowCheck: true, reason: "source_error" },
);
keepsSilent(
  "a newer offer was being prepared while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    await h.prepare("p2");
    h.judged.resolve(true);
  },
  { slowCheck: true },
);
keepsSilent(
  "a newer offer failed while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    await h.prepare("p2", {}, { outcome: "failed" });
    h.judged.resolve(true);
  },
  { slowCheck: true, refusals: ["not_prepared"] },
);
keepsSilent(
  "the offer was turned down while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    await h.decide("p1", "reject");
    h.judged.resolve(true);
  },
  { slowCheck: true, reason: "stale_generation" },
);
keepsSilent(
  "the run was cancelled while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    h.controller.abort();
    h.judged.resolve(true);
  },
  { slowCheck: true, reason: "cancelled" },
);
keepsSilent("a newer offer replaced the one that was read back", async (h) => {
  await offered(h);
  await h.prepare("p2");
  await h.arm("p1");
});
keepsSilent(
  "the older of two offers was presented",
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare("p1");
    await h.prepare("p2");
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
  { refusals: ["other_offer_presented"] },
);
keepsSilent(
  "the first of two overlapping offers was answered last",
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare("p1", {}, { meanwhile: () => h.prepare("p2") });
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
  { refusals: ["superseded", "other_offer_presented"] },
);
keepsSilent(
  "another provider session presented the offer",
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare("p1");
    await h.present("p1", {}, { wire: { connection_sha256: "connection-2" } });
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
  { refusals: ["other_offer_presented"] },
);
keepsSilent("the readback began before its offer was presented", async (h) => {
  await h.asked();
  await h.played(1);
  await h.prepare("p1");
  const said = h.assistant(longReadback(h));
  await h.until(() => h.count("speech_started") === 2);
  h.hold();
  await h.present("p1");
  h.release();
  await said;
  await h.arm("p1");
});
keepsSilent(
  "the provider session was replaced while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    await h.connect("connection-2");
    h.judged.resolve(true);
  },
  { slowCheck: true },
);
keepsSilent(
  "another readback was completed while this one was checked",
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.present("p0");
    await h.prepare("p1");
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1");
    await h.arm("p0", 2);
    h.judged.resolve(true);
    await forceAnswer(h);
  },
  {
    slowCheck: true,
    reason: "stale_generation",
    refusals: ["other_offer_presented"],
  },
);
keepsSilent("the assistant decided before the caller answered", async (h) => {
  await offered(h);
  await h.decide("p1", "confirm");
  await h.arm("p1");
});
keepsSilent("this run does not say which order it may cancel", heardThen({}), {
  source: { cancellation: undefined },
  missing: ["cancellation_booking"],
  refusals: ["booking_not_pinned", "other_offer_presented"],
});
keepsSilent("nothing can check what the caller heard", heardThen({}), {
  source: { cancellation: pinned },
  missing: ["cancellation_readback_check"],
});
keepsSilent("the check of the readback broke", heardThen({}), {
  source: {
    cancellation: {
      ...pinned,
      hearsReadback: () => {
        throw new Error("the recogniser is gone");
      },
    },
  },
  reason: "source_error",
});

/** A command as the executor writes it, for one planned clip of one call. */
const play = (h, caseId, scenario, position, change = {}) => ({
  type: "play",
  case_id: caseId,
  callIdHash: h.line.callIdHash,
  media: compileCase(caseId, realIndex, { scenario }).media_plan[position],
  ...change,
});
for (const [name, command] of [
  ["the answer before any offer", (h) => play(h, B05, FREE, 1)],
  ["the question a second time", (h) => play(h, B05, FREE, 0)],
  ["the answer of the late call", (h) => play(h, B05, LATE, 1)],
  ["the sentence of another case", (h) => play(h, G03, REAR, 0)],
  [
    "a clip for another call",
    (h) => play(h, B05, FREE, 1, { callIdHash: "call#another" }),
  ],
  [
    "a command without a clip",
    (h) => play(h, B05, FREE, 1, { media: undefined }),
  ],
])
  keepsSilent(
    `${name} was sent past the executor`,
    async (h) => {
      await h.asked();
      await h.played(1);
      h.line.send(command(h));
    },
    { reason: "source_error" },
  );

test("a first clip that is not this call's own question stays off the line", async (t) => {
  const [question] = compileCase(B05, realIndex, { scenario: FREE }).media_plan;
  const [late] = compileCase(B05, realIndex, { scenario: LATE }).media_plan;
  for (const change of [
    { callIdHash: "call#another" },
    { case_id: G03 },
    { media: undefined },
    { media: { ...question, utterance_id: late.utterance_id } },
    { media: { ...question, transcoded_sha256: late.transcoded_sha256 } },
  ]) {
    const h = await call(t, B05, FREE);
    await h.until(() => h.count("rtp") === 2);
    h.line.send(play(h, B05, FREE, 0, change));
    assert.equal((await h.done).reason, "source_error");
    assert.equal(h.line.diagnostics().failure, "clip_not_allowed");
    const { clips, commands } = await h.left();
    assert.deepEqual([clips, commands.includes('"play"')], [[], false]);
  }
});

test("an answer sent past the executor still needs its own readback", async (t) => {
  const h = await call(t, B05, FREE, { slowCheck: true });
  await heardThen({})(h);
  h.line.send(play(h, B05, FREE, 1));
  h.judged.resolve(true);
  await h.settle();
  assert.equal((await h.done).reason, "source_error");
  assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]));
});

test("an answer that is sent again while it is being sent is played once", async (t) => {
  let again = 0;
  const h = await call(t, B05, FREE, {
    beforePlay(h, media) {
      if (media.utterance_id !== SPOKEN[FREE][1].utterance_id) return;
      again += 1;
      h.line.send(play(h, B05, FREE, 1));
    },
  });
  await offered(h);
  await h.arm("p1");
  await h.played(2);
  const result = await h.done;
  assert.equal(again, 1);
  assert.equal(result.reason, "source_error");
  assert.equal(result.commands.length, 2);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});

test("a source that serves another call releases nothing", async (t) => {
  const h = await call(t, B05, FREE, {
    execution: { callIdHash: "call#another" },
  });
  await h.asked();
  const { clips } = await h.left();
  const result = await h.done;
  assert.deepEqual([clips, result.commands], [[], []]);
  assert.equal(result.reason, "missing_event");
});

test("a renamed or changed recording is refused by the caller process", async (t) => {
  const [question, answer] = SPOKEN[FREE];
  const swap = (target, change) =>
    playbackAssets.map((asset) =>
      asset === target
        ? { ...asset, transcoded: { ...asset.transcoded, ...change } }
        : asset,
    );
  const elsewhere = ({ transcoded }) => ({ location: transcoded.location });
  for (const [assets, left] of [
    [swap(question, elsewhere(answer)), []],
    [swap(question, { sha256: "0".repeat(64) }), []],
    [swap(answer, elsewhere(question)), locations(question)],
    [swap(answer, { sha256: "0".repeat(64) }), locations(question)],
  ]) {
    const h = await call(t, B05, FREE, { assets });
    if (left.length) {
      await offered(h);
      await h.arm("p1");
    } else await h.asked();
    // The process ends itself. Nothing here hangs up.
    await h.until(() => h.count("closed") === 1);
    const { exit, clips } = await h.left();
    assert.equal(exit.code, 1);
    assert.match(exit.stderr, /clip does not match its SHA-256/u);
    assert.deepEqual(clips, left);
    assert.equal(h.line.diagnostics().played.length, left.length);
  }
});

// ---- What the finished call shows -------------------------------------------

test("the check after the call names what a scenario did not show", () => {
  const callIdHash = "call-a";
  const offer = {
    type: "proposal_presented",
    callIdHash,
    atMs: 30,
    effect: "cancel_booking",
    feeMinor: 0,
    playbackIdHash: "readback",
  };
  const fee = (feeMinor, atMs = 20) => ({
    type: "tool_call_completed",
    callIdHash,
    atMs,
    cancellationQuote: { feeMinor },
  });
  const clip = (atMs, playbackIdHash) => ({
    type: "play",
    atMs,
    playbackIdHash,
    media: {},
  });
  const receipt = { type: "receipt_committed", callIdHash, atMs: 50 };
  const good = {
    scenario: FREE,
    commands: [clip(10, "greeting"), clip(40, "readback")],
    offers: [offer],
    events: [fee(0), offer, receipt],
  };
  const reasonsOf = ({ scenario, commands, offers, events }) =>
    verifyScenarioRun({
      caseId: B05,
      callIdHash,
      events,
      executionResult: {
        scenario,
        commands,
        state: {
          atMs: 60,
          calls: {},
          handoffs: {},
          waits: offers.map((lastObserved) => ({
            status: "observed",
            target: { type: "proposal_presented" },
            lastObserved,
          })),
        },
      },
    }).scenario.reasons;
  for (const [change, expected] of [
    [{}, []],
    [{ events: [offer, receipt] }, ["scenario_fee_not_observed"]],
    [{ events: [fee(null), receipt] }, ["scenario_fee_not_observed"]],
    // Every quote counts, so a second one cannot be hidden behind the first.
    [{ events: [fee(0), fee(50), receipt] }, ["scenario_fee_mismatch"]],
    [
      { commands: good.commands.slice(0, 1) },
      ["scenario_change_without_answer"],
    ],
    [
      { events: [fee(0), { ...receipt, atMs: 39 }] },
      ["scenario_change_without_answer"],
    ],
    [
      {
        events: [
          fee(0),
          {
            type: "tool_call_started",
            callIdHash,
            atMs: 25,
            confirmationDecision: "confirm",
          },
        ],
      },
      ["scenario_change_without_answer"],
    ],
    [
      {
        events: [
          fee(0),
          {
            type: "confirmation_decided",
            callIdHash,
            atMs: 25,
            decision: "confirm",
          },
        ],
      },
      ["scenario_change_without_answer"],
    ],
    ...[
      [],
      [{ ...offer, effect: "create_booking" }],
      [{ ...offer, feeMinor: null }],
      [{ ...offer, atMs: 41 }],
      [{ ...offer, playbackIdHash: "greeting" }],
    ].map((offers) => [{ offers }, ["scenario_answer_without_readback"]]),
    [
      { commands: [...good.commands, clip(45, "readback")] },
      ["scenario_repeated_clip"],
    ],
    [{ scenario: "another" }, ["unknown_scenario"]],
    // Another call's receipt says nothing about this one.
    [
      {
        commands: good.commands.slice(0, 1),
        events: [fee(0), { ...receipt, callIdHash: "call-b" }],
      },
      [],
    ],
  ])
    assert.deepEqual(reasonsOf({ ...good, ...change }), expected);
  assert.equal(detectForbiddenInjections({ events: good.events }).ok, true);
});

test("the stand-in offer has the keys that the formal API sends", () => {
  const source = readFileSync(
    new URL(
      "../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const keys = [
    "task_ref",
    "operation_ref",
    "proposal_ref",
    "effect",
    "booking_ref",
    "fee_minor",
    "fee_known",
    "currency",
    "policy_note",
    "authoritative_readback",
    "expires_at",
  ];
  // The other one belongs to cancelling an order to book it again.
  assert.deepEqual(
    Array.from(
      source.matchAll(
        /return this\.ok\(\s*"prepare_booking_cancellation",\s*\{([^}]*)\}/gu,
      ),
      ([, reply]) =>
        Array.from(reply.matchAll(/^\s*(\w+):/gmu), ([, key]) => key),
    ),
    [keys.toSpliced(9, 0, "replacement_proposal_ref"), keys],
  );
  // The readback names the terms, and the two wordings used above are its own.
  assert.ok(source.includes("請確認是否取消訂單 ${"));
  assert.ok(source.includes("：${evaluation.policyNote}`"));
  assert.ok(source.includes(termsOf(0)));
  assert.ok(source.includes("取消費用為 ${feeMinor} 元。"));
});
