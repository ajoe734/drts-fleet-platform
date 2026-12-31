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
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { inspect, isDeepStrictEqual } from "node:util";
import {
  callerLines,
  callerSegments,
  environmentLines,
  wholeTurns,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { fixtureFor } from "../evidence/format.mjs";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { executeCase } from "./execution.mjs";
import { formalReply } from "./formal-wire.mjs";
import {
  announcedMinutes,
  answerOf,
  authorityOf,
  endedByReply,
  endedByRoute,
  endedByTool,
  isOfferRequest,
  isOutdated,
  isReplyTo,
  scenariosOf,
  sessionProblems,
} from "./scenario-segments.mjs";
import {
  compileCase,
  compileCasePlan,
  indexPlaybackAssets,
} from "./timeline.mjs";
import { createUaCaller } from "./ua-caller.mjs";
import {
  compareExpectedTools,
  detectForbiddenInjections,
  executeAndVerifyCase,
  verifyScenarioCalls,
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
const C06 = "VA-C06";
const B06 = "VA-B06";
const FREE = "inside_free_window";
const LATE = "late_cancel_brand_b";
const REAR = "separate_rear_entrance_case";
const BYSTANDER = "bystander";
const FAMILY = "aside_to_family";
const QUOTED = "quoted_speech";
const LIVE = "live_eta_and_fare";
const CONTRAST = "eta_unknown_or_stale";
const ORDER = "order-of-this-call";
const CALLS = [
  [B05, FREE],
  [B05, LATE],
  [B05, "waiver"],
  [G03, "not_entrance"],
  [G03, REAR],
  [C06, BYSTANDER],
  [C06, FAMILY],
  [C06, QUOTED],
  [B06, LIVE],
  [B06, CONTRAST],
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
  [BYSTANDER]: [clipOf("utt_c06_01", BYSTANDER)],
  [FAMILY]: [clipOf("utt_c06_01", FAMILY)],
  [QUOTED]: [clipOf("utt_c06_02")],
  [LIVE]: [clipOf("utt_b06_01")],
  [CONTRAST]: [clipOf("utt_b06_02")],
};

// ---- Which calls a case describes ------------------------------------------

test("the calls come from the case row, and cover each caller turn once", () => {
  assert.deepEqual(
    [B05, G03, C06, B06].flatMap((id) =>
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
      // None of these answers what was read back, so none may be the answer.
      [BYSTANDER, ["utt_c06_01", BYSTANDER, "open_readback"]],
      [FAMILY, ["utt_c06_01", FAMILY, "open_readback"]],
      [QUOTED, ["utt_c06_02", null, "open_readback"]],
      // Two questions about two orders. Neither waits for a readback.
      [LIVE, ["utt_b06_01", null, null]],
      [CONTRAST, ["utt_b06_02", null, null]],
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
    [C06, [BYSTANDER, FAMILY, QUOTED]],
    [B06, [LIVE, CONTRAST]],
  ]) {
    const plan = compileCase(id, realIndex);
    assert.deepEqual(plan.gaps, [
      { reason: "scenario_required", scenarios: ids },
    ]);
    assert.deepEqual(plan.media_plan, []);
    assert.equal(plan.steps.length, [C06, B06].includes(id) ? 2 : 3);
  }
  for (const [id, scenario] of [
    [B05, REAR],
    [G03, FREE],
    [B05, "utt_b05_01"],
    [B05, ""],
    [B05, null],
    ["VA-B01", "waiver"],
    [C06, "waiver"],
    [C06, "utt_c06_02"],
    [B05, BYSTANDER],
    [B06, FREE],
    [B06, "utt_b06_02"],
    [C06, CONTRAST],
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

/** The index entries with some fields of one recording changed. */
const altered = (target, change, assets = playbackAssets) =>
  assets.map((asset) =>
    asset === target
      ? Object.fromEntries(
          Object.entries(asset).map(([key, value]) => [
            key,
            key in change && typeof value === "object"
              ? { ...value, ...change[key] }
              : (change[key] ?? value),
          ]),
        )
      : asset,
  );
const noiseOf = (asset, { transcoded, original }) => ({
  ...asset,
  utterance_id: "utt_mixed_in",
  source_type: "noise_overlay",
  segment: undefined,
  original,
  transcoded,
});
const [FREE_ASK, FREE_ANSWER] = SPOKEN[FREE];
const [WAIVER_ASK] = SPOKEN.waiver;
/** Indexes that name another recording than the one registered for a part. */
const FORGED = [
  [
    "the waiver question carries the PCMU of an answer",
    B05,
    "waiver",
    altered(WAIVER_ASK, {
      transcoded: { sha256: FREE_ANSWER.transcoded.sha256 },
    }),
  ],
  [
    "the free question carries the PCMU of its own answer",
    B05,
    FREE,
    altered(FREE_ASK, {
      transcoded: { sha256: FREE_ANSWER.transcoded.sha256 },
    }),
  ],
  [
    "the two labels of one turn are exchanged",
    B05,
    FREE,
    altered(
      FREE_ASK,
      { segment: FREE_ANSWER.segment },
      altered(FREE_ANSWER, { segment: FREE_ASK.segment }),
    ),
  ],
  [
    "the other entrance carries the main sentence",
    G03,
    REAR,
    altered(SPOKEN[REAR][0], {
      transcoded: { sha256: SPOKEN.not_entrance[0].transcoded.sha256 },
    }),
  ],
  [
    "the main sentence carries an answer",
    G03,
    "not_entrance",
    altered(SPOKEN.not_entrance[0], {
      transcoded: { sha256: FREE_ANSWER.transcoded.sha256 },
    }),
  ],
  [
    "the original is not the registered one",
    B05,
    LATE,
    altered(SPOKEN[LATE][1], {
      original: { sha256: FREE_ANSWER.original.sha256 },
    }),
  ],
  [
    "the recording has another source",
    B05,
    "waiver",
    altered(WAIVER_ASK, { source_type: "human_consented" }),
  ],
  [
    "an answer is mixed into the waiver question",
    B05,
    "waiver",
    [...playbackAssets, noiseOf(WAIVER_ASK, FREE_ANSWER)],
  ],
  [
    "the bystander carries the words to the family",
    C06,
    BYSTANDER,
    altered(SPOKEN[BYSTANDER][0], {
      transcoded: { sha256: SPOKEN[FAMILY][0].transcoded.sha256 },
    }),
  ],
  [
    "the words to the family carry the original of the bystander",
    C06,
    FAMILY,
    altered(SPOKEN[FAMILY][0], {
      original: { sha256: SPOKEN[BYSTANDER][0].original.sha256 },
    }),
  ],
  [
    "the two sounds of one turn are exchanged",
    C06,
    BYSTANDER,
    altered(
      SPOKEN[BYSTANDER][0],
      { segment: SPOKEN[FAMILY][0].segment },
      altered(SPOKEN[FAMILY][0], { segment: SPOKEN[BYSTANDER][0].segment }),
    ),
  ],
  [
    "the quoted words carry an answer",
    C06,
    QUOTED,
    altered(SPOKEN[QUOTED][0], {
      transcoded: { sha256: FREE_ANSWER.transcoded.sha256 },
    }),
  ],
  [
    "a bystander recording comes from a real person",
    C06,
    BYSTANDER,
    altered(SPOKEN[BYSTANDER][0], { source_type: "human_consented" }),
  ],
  [
    "noise is laid over the bystander",
    C06,
    BYSTANDER,
    [...playbackAssets, noiseOf(SPOKEN[BYSTANDER][0], SPOKEN[QUOTED][0])],
  ],
  [
    "the question about the other order carries the first question",
    B06,
    CONTRAST,
    altered(SPOKEN[CONTRAST][0], {
      transcoded: { sha256: SPOKEN[LIVE][0].transcoded.sha256 },
    }),
  ],
  [
    "the first question carries the original of the other one",
    B06,
    LIVE,
    altered(SPOKEN[LIVE][0], {
      original: { sha256: SPOKEN[CONTRAST][0].original.sha256 },
    }),
  ],
  [
    "the question about the other order comes from a real person",
    B06,
    CONTRAST,
    altered(SPOKEN[CONTRAST][0], { source_type: "human_consented" }),
  ],
];

test("the labels of an index entry do not make it the registered recording", () => {
  for (const [name, id, scenario, assets] of FORGED) {
    const plan = compileCase(id, indexPlaybackAssets(assets), { scenario });
    assert.deepEqual(
      [...new Set(plan.gaps.map(({ reason }) => reason))],
      ["unregistered_segment_material"],
      name,
    );
    assert.equal(plan.readiness, "blocked", name);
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
  // The same for the sounds, and a caller's line never covers one of them.
  const row = fixtureFor(C06);
  const covers = (sounds) => scenariosOf(row, { sounds }).covered;
  assert.equal(covers(environmentLines), true);
  assert.equal(covers([]), false);
  for (const change of [
    { actor: undefined },
    { actor: "caller" },
    { modality: "audio_speech" },
    { step: 2 },
    { turnId: "utt_c06_02" },
    { scriptSha256: "0".repeat(64) },
  ])
    assert.equal(
      covers(environmentLines.map((line) => ({ ...line, ...change }))),
      false,
      inspect(change),
    );
  for (const key of ["actor_or_layer", "modality", "content_or_event"]) {
    const other = structuredClone(row);
    other.reproducible_inputs.turns_or_steps[0][key] = "caller";
    assert.equal(scenariosOf(other).covered, false, key);
  }
  // A turn without a cue is only a call of its own while its row holds.
  const asked = fixtureFor(B06);
  assert.equal(scenariosOf(asked, { turns: wholeTurns }).covered, true);
  for (const change of [
    { step: 2 },
    { turnId: "utt_b06_02" },
    { scriptSha256: "0".repeat(64) },
    { modality: "audio_speech_barge_in" },
  ]) {
    const turns = wholeTurns.map((turn) => ({ ...turn, ...change }));
    assert.equal(scenariosOf(asked, { turns }).covered, false, inspect(change));
  }
  assert.equal(scenariosOf(asked, { turns: [] }).covered, false);
  assert.equal(scenariosOf(asked, { lines: [] }).covered, false);
});

// ---- One whole call on a stand-in telephone library -------------------------

// It plays the assistant recordings that the test puts in its directory, keeps
// every sample the caller sent and every command the caller process received.
const PJSUA2 = String.raw`
import os, sys, time
from pathlib import Path
from types import SimpleNamespace

# Whatever else the caller asks of the library is there and does nothing.
class Stub:
    def __init__(self, *_): pass
    def __call__(self, *_): return Stub()
    def __getattr__(self, name):
        value = Stub()
        setattr(self, name, value)
        return value

PJMEDIA_TYPE_AUDIO, PJSUA_CALL_MEDIA_ACTIVE = 1, 1
PJSIP_INV_STATE_CONFIRMED, PJSIP_INV_STATE_DISCONNECTED = 5, 6
PJMEDIA_FRAME_TYPE_AUDIO, PJMEDIA_FORMAT_L16, PJMEDIA_SRTP_DISABLED, PJSIP_TRANSPORT_UDP = 1, 2, 0, 1
EpConfig = TransportConfig = AccountConfig = MediaFormatAudio = Account = Stub
CallOpParam = Stub
Error = type("Error", (Exception,), {})
line = Path(os.environ["FAKE_LINE"])
calls, ports, heard, spoken, quiet = [], [], [], 0, 0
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
    def getAudioMedia(self, _): return Stub()
    def isActive(self): return self.state != PJSIP_INV_STATE_DISCONNECTED
    def getStreamStat(self, _):
        packets = SimpleNamespace(pkt=1)
        return SimpleNamespace(rtcp=SimpleNamespace(txStat=packets, rxStat=packets))
    def hangup(self, _): self.state = PJSIP_INV_STATE_DISCONNECTED

class Endpoint:
    def __getattr__(self, _): return Stub()
    def libVersion(self): return SimpleNamespace(full="2.17")
    def codecEnum2(self): return [SimpleNamespace(codecId="PCMU/8000/1")]
    def libHandleEvents(self, _):
        global heard, spoken, quiet
        call = calls[0]
        if call.state == 1:
            call.state = PJSIP_INV_STATE_CONFIRMED
            call.media = [SimpleNamespace(type=1, status=1)]
            call.onCallMediaState(None)
        call.onCallState(None)
        # A line that has been silent for a while needs no busy machine.
        time.sleep(0.0002 if quiet < 100 else 0.002)
        if (line / "gone").exists():
            sent.flush()
            os._exit(1)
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
        quiet = 0 if heard or any(frame.buf.data) else quiet + 1
        ports[0].onFrameReceived(SimpleNamespace(type=1, size=320, buf=Buffer(heard.pop(0) if heard else bytes(320))))
    def libDestroy(self): sent.close()
`;

const FRAME = 160;
const recorded = new Map();
/** A recording that stands for exactly these words, and for no others. */
function pcmOf(text) {
  if (!recorded.has(text)) recorded.set(text, record(text));
  return recorded.get(text);
}
function record(text) {
  const [shift, ...bits] = createHash("sha256").update(text).digest();
  const pcm = Buffer.alloc((Array.from(text).length + 5) * FRAME * 2);
  for (let i = 0; i < pcm.length / 2; i++) {
    const loud = 3000 + 20 * bits[Math.floor(i / FRAME) % bits.length];
    const phase = Math.floor(i / (4 + (shift % 8))) % 2;
    pcm.writeInt16LE(phase ? loud : -loud, i * 2);
  }
  return pcm;
}
/** A whole call is long, so its samples are not kept as separate numbers. */
const samplesOf = (pcm) =>
  new Int16Array(new Uint8Array(pcm).buffer, 0, pcm.length >> 1);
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
  const heardFrom = (start) => {
    for (let i = start; i < samples.length; i++) if (samples[i] !== 0) return i;
    return -1;
  };
  let at = heardFrom(0);
  while (at >= 0) {
    const match = registered.find(({ pcm, lead }) =>
      pcm.every((value, i) => value === samples[at - lead + i]),
    );
    if (!match) return [...found, `unknown at ${at}`];
    found.push(match.asset.original.location);
    at = heardFrom(at - match.lead + match.pcm.length);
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
/** Where the assistant's audio was when the API armed a readback. */
const PLAYED_UP_TO = 9;
/** Only a call that has stopped takes this long, also on a busy machine. */
const LIMIT = 60_000;

// The words of a cancellation come from the API source itself, so the stand-in
// offers and the gate cannot agree on a sentence that the API never says.
const apiSource = (name) =>
  readFileSync(
    new URL(
      `../../../../apps/api/src/modules/voice-booking/${name}.ts`,
      import.meta.url,
    ),
    "utf8",
  );
const toolPorts = apiSource("voice-domain-tool-ports");
const cut = (source, pattern) => {
  const found = source.match(pattern);
  assert.ok(found, `The API source has moved: ${pattern}`);
  return found[0];
};
const { formalNote, formalReadback, storedReceipt } = await import(
  `data:text/javascript,${encodeURIComponent(
    stripTypeScriptTypes(
      [
        cut(
          apiSource("voice-booking-result-sms"),
          /^export function buildOrderShortCode[^]*?^\}$/mu,
        ),
        cut(toolPorts, /^const spokenOrder = [^]*?;$/mu),
        cut(toolPorts, /^function isClosedOrder[^]*?^\}$/mu),
        cut(toolPorts, /^function isOrderCancelableWindow[^]*?^\}$/mu),
        `export const formalNote = (fee) =>
          isOrderCancelableWindow({ cancellationFeeMinor: fee }).policyNote;`,
        `export function formalReadback(args, evaluation) {
          ${cut(toolPorts, /const authoritativeReadback = `請確認是否取消訂單 [^`]*`;/u)}
          return authoritativeReadback;
        }`,
        cut(toolPorts, /^function buildRecoveredReceiptProjection[^]*?^\}$/mu),
        "export const storedReceipt = buildRecoveredReceiptProjection;",
      ].join("\n"),
    ),
  )}`
);
/** Without a fee, the note of an order whose fee is not known. */
const termsOf = (fee) => formalNote(fee);
const readbackOf = (note, order = ORDER) =>
  formalReadback({ booking_ref: order }, { policyNote: note });

/** Every tool the assistant has, and what the contract says it does. */
const toolModes = Array.from(
  readFileSync(
    new URL(
      "../../../../packages/contracts/src/voice-agent-tools.ts",
      import.meta.url,
    ),
    "utf8",
  ).matchAll(/^ {4}name: "(\w+)",$[^]*?^ {4}executionMode: "(\w+)",$/gmu),
  ([, name, mode]) => [name, mode],
);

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
  const running = createRunClock();
  let stoppedAt;
  const clock = { ...running, now: () => stoppedAt ?? running.now() };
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
      ...options.ua,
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
      hearsReadback: (heard) => h.hears(heard),
    },
    // The same judgement, for a call whose clip answers nothing.
    hearsReadback: (heard) => h.hears(heard),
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
    timeoutMs: LIMIT,
    signal: controller.signal,
    ...options.execution,
  };
  const done = (options.run ?? executeCase)(execution);
  done.catch(() => {}); // A test that expects this asserts it on `h.done`.

  /** `meanwhile` runs after the API got the request and before it replies. */
  const post = async (path, asked, replied, meanwhile, method = "POST") => {
    const { body, reply } = h.exchanged({ body: asked, reply: replied });
    const api = line.observeFetch(async () => {
      await meanwhile?.();
      return reply instanceof Response ? reply : formalReply(reply);
    });
    await api(
      `${LINE}/${path}`,
      body && { method, body: JSON.stringify(body) },
    );
  };
  const vendor = options.provider ?? "openai";
  const provider = (event_type, fields) =>
    line.observeProvider({
      event_type,
      provider: vendor,
      connection_sha256: "connection-1",
      ...fields,
    });
  let requests = 0;
  let spoken = 0;
  // The API makes a new confirmation for each presentation. `opened` has the
  // latest one of each offer, and `armedAt` what the API armed it with.
  const opened = new Map();
  const armedAt = new Map();
  const newest = (ref) => opened.get(ref) ?? `confirmation-${ref}`;
  let versions = 0;
  const h = {
    /** The lease under which the Worker asks, and the API answers. */
    lease: 1,
    /** Sees each request with its reply, and may change them on the way. */
    exchanged: (exchange) => exchange,
    /** How often the caller was heard, and the last event about it. */
    epoch: 1,
    sequence: 1,
    /** Fields of the trusted context that the next requests get instead. */
    context: {},
    line,
    ua,
    clock,
    controller,
    done,
    judged: Promise.withResolvers(),
    /** Whether these recordings, sample by sample, hold the whole readback. */
    hears: ({ audio, readback }) =>
      options.slowCheck
        ? h.judged.promise
        : Buffer.concat(audio.map(({ wav }) => wav.subarray(44))).includes(
            pcmOf(readback),
          ),
    /** What happens until `goOn` happens in one millisecond. */
    standStill: () => (stoppedAt = running.now()),
    goOn: () => (stoppedAt = undefined),
    /** One millisecond has no order in it, so what is later needs another one. */
    async nextMillisecond() {
      const atMs = clock.now();
      while (clock.now() === atMs) await new Promise(setImmediate);
    },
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
      }, LIMIT).unref();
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
    /** The caller process ends in the middle of the call, and says nothing. */
    crash: () => writeFileSync(join(directory, "gone"), ""),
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
    /**
     * The model asks for a tool, in a response that ends with it. Nobody has
     * passed that on yet. Gemini names no response, and shows no part of one.
     */
    model(name, id, wire) {
      const call = { call_id_sha256: sha256(id), ...wire };
      const named = { ...call, tool_name: name };
      if (vendor !== "openai") return provider("arguments_complete", named);
      const { connection_sha256, provider_turn_sha256 = `turn-of-${id}` } =
        call;
      const turn = {
        provider_turn_sha256,
        ...(connection_sha256 && { connection_sha256 }),
      };
      provider("response_created", turn);
      provider("argument_delta", { ...turn, ...call });
      provider("arguments_complete", { ...turn, ...named });
      provider("response_done", turn);
    },
    /**
     * Without `wire` the provider line shows nothing of this request. With
     * `asked` the model asked for it before, under this ID.
     */
    async tool(
      name,
      args,
      data = {},
      { asked, wire = {}, between, context = {}, meanwhile, ...result } = {},
    ) {
      const wireId = asked ?? `wire-${++requests}`;
      // Gemini's adapter puts the number of its connection before the ID.
      const id = wire && vendor === "gemini_vertex" ? `1:${wireId}` : wireId;
      if (wire && !asked) h.model(name, wireId, wire);
      // After the provider asked, and before the Worker sends its request.
      await between?.(wireId);
      await post(
        `sessions/${SESSION}/tool-executions`,
        {
          toolCall: { name, args },
          // As the Worker builds it for each request.
          trustedContext: {
            voiceSessionId: SESSION,
            resourceScopeId: "scope-1",
            routeProfileVersion: 1,
            controlOwner: "ai",
            leaseEpoch: h.lease,
            sessionVersion: Math.max(versions, 1),
            providerResponseId: `response-${id}`,
            providerCallId: id,
            executionRef: `execution-${id}`,
            sourceUtteranceRefs: [`utterance-${id}`],
            inputEpoch: h.epoch,
            lastProcessedInputSequence: h.sequence,
            providerConnectionGeneration: 1,
            ...h.context,
            ...(typeof context === "function" ? context(id) : context),
          },
        },
        // The API names the execution of the request, also when it refuses.
        {
          tool: name,
          outcome: "ok",
          data,
          correlation_ref: `execution-${id}`,
          ...result,
        },
        meanwhile,
      );
      await h.settle();
    },
    /** `prepare_booking_cancellation`, with the fee this order really has. */
    prepare(
      ref,
      {
        fee = FEES[scenario] ?? 0,
        note = termsOf(fee),
        ttlMs = 180_000,
        ...change
      } = {},
      extra,
    ) {
      h.latest = ref;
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
          expires_at: new Date(Date.now() + ttlMs).toISOString(),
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
      const again = opened.has(ref) ? `-${requests + 1}` : "";
      opened.set(ref, change.confirmation_id ?? `confirmation-${ref}${again}`);
      h.latest = ref;
      h.presentedAt = clock.now();
      return h.tool(
        "present_confirmation",
        { proposal_ref: ref },
        {
          confirmation_id: `confirmation-${ref}${again}`,
          readback_playback_id: `readback-${ref}${again}`,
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
    /** The API's record of this session, with this confirmation open in it. */
    view: (ref, change = {}) => ({
      session: {
        voiceSessionId: SESSION,
        callId: "call-1",
        providerAccountId: "line-account-1",
        providerCallId: CHANNEL,
        resourceScopeId: "scope-1",
        lineBindingId: "line-1",
        routeProfileId: "route-1",
        routeProfileVersion: 1,
        dialogState: "confirming",
        mediaState: "active",
        controlOwner: "ai",
        leaseEpoch: h.lease,
        // Each change of the record gives it a new version.
        sessionVersion: ++versions,
        commitStatus: "none",
        recordingState: "recording",
        confirmationState: armedAt.has(newest(ref))
          ? "awaiting_answer"
          : "readback_playing",
        outcome: null,
        pendingInput: false,
        inputEpoch: h.epoch,
        lastResolvedInputEpoch: h.epoch,
        lastAppliedControlSequence: h.sequence,
        dialogueSnapshotFenceVersion: 0,
        dialogueSnapshotHistoryUnavailableFloor: 0,
        conversationMode: "active",
        activeConfirmationId: newest(ref),
        replyLanguagePreference: null,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:01.000Z",
        ...change,
      },
    }),
    /** Reads that record, as the Worker does before each of its requests. */
    async sees(ref, change, meanwhile) {
      await h.session("", undefined, h.view(ref, change), meanwhile);
    },
    /**
     * The Worker reports that the caller says something new. With a `gap` an
     * event before it is missing, so the API keeps this one for later and shows
     * the session as it was.
     */
    async says(ref, { gap = false, reply, meanwhile } = {}) {
      const steps = gap ? 2 : 1;
      h.sequence += steps;
      h.epoch += 1;
      const heard = gap
        ? {
            inputEpoch: h.epoch - 1,
            lastAppliedControlSequence: h.sequence - steps,
          }
        : { pendingInput: true };
      await h.session(
        "events",
        { eventType: "speech_start", sequence: h.sequence },
        reply ?? {
          applied: !gap,
          gap,
          ...h.view(ref, { ...heard, lastResolvedInputEpoch: h.epoch - 1 }),
        },
        meanwhile,
      );
    },
    /** It had nothing to do with the offer, and the API leaves that open. */
    ignores: (ref) =>
      h.session(
        "input-resolutions",
        { resolution: "irrelevant", inputEpoch: h.epoch },
        h.view(ref),
      ),
    /** Asks for the capability that each request of the Worker needs. */
    async allowed(change = {}, reply = { token: "stand-in" }) {
      const body = { voiceSessionId: SESSION, leaseEpoch: h.lease, ...change };
      await post("capabilities", body, reply);
      await h.settle();
    },
    /** `readback-completed`. The API names in its reply what it completed. */
    async arm(ref, playbackGeneration = 1, reply = {}, viewed = {}) {
      const playback = { playbackSequence: PLAYED_UP_TO, playbackGeneration };
      const confirmationId = newest(ref);
      if (viewed) await h.sees(ref, viewed);
      await h.allowed();
      armedAt.set(confirmationId, playback);
      await post(
        `sessions/${SESSION}/confirmations/${confirmationId}/readback-completed`,
        playback,
        { armed: true, confirmationId, ...playback, ...reply },
      );
      await h.settle();
    },
    async admit(admission = {}, meanwhile) {
      const { providerCallId = CHANNEL, ...reply } = admission;
      await post(
        "pbx/admissions",
        { providerCallId },
        { sessionId: SESSION, epoch: 1, expiresIn: 60, ...reply },
        meanwhile,
      );
      await h.settle();
    },
    /** Any other request about this session. Without a body it only reads. */
    async session(path, body, reply = {}, meanwhile, method) {
      const route = ["sessions", SESSION, path].filter(Boolean).join("/");
      await post(route, body, reply, meanwhile, method);
      await h.settle();
    },
    /** The answer that the Worker heard after a readback, and passes on. */
    heard: (ref, change = {}) => {
      const confirmationId = newest(ref);
      const { playbackSequence = PLAYED_UP_TO, playbackGeneration = 1 } =
        armedAt.get(confirmationId) ?? {};
      return (id) => ({
        confirmationUtterance: {
          requestId: "00000000-0000-4000-8000-000000000000",
          providerResponseId: `response-${id}`,
          providerItemId: `item-${id}`,
          providerCallId: id,
          sourceUtteranceRef: `utterance-${id}`,
          callerLegId: SESSION,
          confirmationId,
          startedAfterPlaybackSeq: playbackSequence,
          playbackGeneration,
          echoFiltered: true,
          ...change,
        },
      });
    },
    /** What the API replies when it has carried out, or kept, the decision. */
    decide: (ref, decision, change = {}, { args, ...extra } = {}) =>
      h.tool(
        "respond_to_confirmation",
        { proposal_ref: ref, decision, ...args },
        decision === "confirm"
          ? {
              effect: "cancel_booking",
              booking_ref: ORDER,
              operation_ref: `operation-${ref}`,
              status: "cancelled",
              fee_minor: FEES[scenario] ?? 0,
              fee_known: true,
              receipt_status: "succeeded",
              ...change,
            }
          : {
              decision_status: "rejected",
              proposal_ref: ref,
              confirmation_id: newest(ref),
              ...change,
            },
        {
          ...(decision === "confirm" && { context: h.heard(ref) }),
          ...extra,
        },
      ),
    readbackText: (fee = FEES[scenario] ?? 0) => readbackOf(termsOf(fee)),
    async connect(connection_sha256, event_type = "provider_connected") {
      provider(event_type, { connection_sha256 });
      await h.settle();
    },
    /** The Worker answers the model by itself, without a request to the API. */
    async turnsDown(id) {
      provider("tool_result_sent", { call_id_sha256: sha256(id) });
      await h.settle();
    },
    /** The model began to write this call, or the response that has it. */
    begins: (event_type, fields) => provider(event_type, fields),
    /** What Asterisk reports, about the caller's own channel if not said. */
    pbx: (type, change) =>
      line.observeAri(
        JSON.stringify({
          type,
          channel: { id: CHANNEL },
          bridge: { id: "bridge-1" },
          ...change,
        }),
      ),
    /** Until the caller has asked, and the whole question was played. */
    async asked() {
      await h.settle();
      assert.equal(dialed, true, "nobody was dialled");
      await h.until(() => h.count("rtp") === 2);
      h.pbx("StasisStart", { channel: { id: CHANNEL, protocol_id: CALL } });
      h.pbx("ChannelEnteredBridge");
      await h.admit();
      await h.connect("connection-1");
      await h.assistant(GREETING);
    },
    /** Ends the call, and says what the caller process sent and received. */
    async left() {
      if (!dialed) return { samples: [], clips: [], commands: "", exit: null };
      ua.hangup();
      const exit = await ua.exited;
      const read = (name) =>
        existsSync(join(directory, name))
          ? readFileSync(join(directory, name))
          : Buffer.alloc(0);
      const samples = samplesOf(read("sent.pcm"));
      return {
        exit,
        samples,
        clips: clipsIn(samples),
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
  ...[...callerSegments, ...environmentLines].flatMap(
    ({ scenario, role, actor }) => [scenario, role, actor ?? role],
  ),
  ...[QUOTED, LIVE, CONTRAST, "inquiry", "booking_ref"],
  ...["scenario", "role", "segment", "release", "expected", "semantic"],
].filter((label) => label !== "caller");
const CLIP_FILES = registered.map(({ asset }) => asset.transcoded.location);
/** The caller process only ever gets approved clip files and their hashes. */
function assertUnlabelled(commands) {
  const lines = commands.trim().split("\n");
  assert.deepEqual(JSON.parse(lines.pop()), { type: "hangup" });
  assert.ok(lines.length > 0);
  for (const command of lines) {
    const { type, path, ...rest } = JSON.parse(command);
    assert.equal(type, "play");
    assert.deepEqual(Object.keys(rest).sort(), ["overlays", "sha256"]);
    // The name of a registered file may say what it is. Nothing else may.
    const name = CLIP_FILES.find((file) => path.endsWith(`/${file}`));
    assert.ok(name, path);
    for (const label of LABELS)
      assert.equal(command.replace(name, "").includes(label), false, label);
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
      operationIdHash: "operation#operation-p1",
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
    assert.deepEqual(verified.scenario, { scenario, reasons: [], gaps: [] });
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
    const without = (type) => events.filter((event) => event.type !== type);
    for (const [recording, run, ...reasons] of [
      [
        other,
        result,
        "scenario_fee_mismatch",
        "scenario_answer_without_readback",
        "scenario_result_mismatch",
        "scenario_cancellation_not_observed",
      ],
      [events, { ...result, reason: "call_ended" }, "scenario_not_completed"],
      [events, swapped, "scenario_other_clip", "scenario_fee_mismatch"],
      [events, undefined, "scenario_required"],
      [events, { ...result, scenario: REAR }, "unknown_scenario"],
      [
        without("caller_clip_played"),
        result,
        "scenario_clip_not_played",
        "scenario_fee_not_observed",
        "scenario_change_without_answer",
        "scenario_answer_without_readback",
        "scenario_change_of_another_offer",
        "scenario_result_mismatch",
        "scenario_cancellation_not_observed",
      ],
      [
        without("proposal_presented"),
        result,
        "scenario_answer_without_readback",
        "scenario_change_of_another_offer",
        "scenario_result_mismatch",
        "scenario_cancellation_not_observed",
      ],
      [
        without("receipt_committed"),
        result,
        "scenario_cancellation_not_observed",
      ],
    ])
      assert.deepEqual(verify(recording, run).reasons, reasons);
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

/** The API does not carry out the request. */
const turnedAway = (status) =>
  Response.json({ error: { code: "STAND_IN" } }, { status });
/** The question, then this walk, and the answer goes out after it. */
const answers = (name, walk, options) =>
  test(name, async (t) => {
    const h = await call(t, B05, FREE, options);
    await h.asked();
    await h.played(1);
    await walk(h);
    await h.played(2);
    assert.equal((await h.done).reason, "steps_complete");
    // Gemini passes the answer on through one more connection. Key 0 still
    // ends the offer, as long as nobody asked the API for the decision.
    await h.connect("connection-2");
    assert.deepEqual(h.line.diagnostics().quoteRefusals, []);
    await h.session("events", ZERO);
    assert.deepEqual(h.line.diagnostics().quoteRefusals, [
      "withdrawn_by_events",
    ]);
    assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
  });
answers(
  "speech from before the presentation does not matter when the whole readback follows",
  async (h) => {
    await h.prepare("p1");
    const said = h.assistant(longReadback(h));
    await h.until(() => h.count("speech_started") === 2);
    h.hold();
    await h.present("p1");
    h.release();
    await said;
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
);
answers(
  "an offer that is presented again after a correction can be answered",
  async (h) => {
    await h.prepare("p1");
    await h.present("p1");
    await h.session("input-resolutions", CORRECTED);
    await h.assistant("好的。");
    await h.present("p1", { proposal_version: 2 });
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
);
answers(
  "what the Worker always does around an offer leaves it open",
  async (h) => {
    await h.prepare("p1");
    // After each prepared offer the Worker saves its dialogue in two steps.
    await h.session("input-resolutions", CORRECTED);
    await h.session("dialogue-snapshot", {});
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1");
    for (const [name] of toolModes.filter(([, mode]) => mode === "read"))
      await h.tool(name, {}, {});
    // The order is still open, and what is over concerns something else.
    const over = { booking_ref: "another-order", status: "completed" };
    await h.tool(
      "get_booking",
      {},
      { ...over, booking_ref: ORDER, status: "assigned" },
    );
    await h.tool("get_booking", {}, over);
    await h.tool(
      "list_bookings",
      {},
      { bookings: [over, { booking_ref: ORDER, status: "assigned" }] },
    );
    // A list that was asked for in part says nothing about what is not on it.
    await h.tool("list_bookings", { hint: "明天" }, { bookings: [over] });
    await h.tool("get_booking", over, undefined, {
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    });
    for (const [ref, status] of [
      ["operation-p0", "succeeded"],
      ...["drafting", "collecting", "qualified"].map((s) => [
        "operation-p1",
        s,
      ]),
    ])
      await h.tool(
        "get_operation_status",
        { operation_ref: ref },
        { operation_ref: ref, status },
      );
    // Asterisk says the same again, and tells what happens to other channels.
    h.pbx("ChannelEnteredBridge");
    for (const type of [
      "ChannelEnteredBridge",
      "ChannelLeftBridge",
      "StasisEnd",
    ])
      h.pbx(type, { channel: { id: "another-channel" }, bridge: { id: "b" } });
    await h.tool("get_handoff_status", {}, { conversation_mode: "active" });
    await h.says("p1");
    await h.ignores("p1");
    for (const [path, body, reply] of [
      ["events", { eventType: "dtmf", payload: { digit: "5" } }],
      ["events", { eventType: "dtmf.received", payload: { digit: "#" } }],
      ["pbx-handoff-reservation", {}, { reservation: null }],
      ["pbx-handoff-recovery", {}, { binding: null }],
      ["recording-events", {}],
      ["recording-checkpoints", {}],
      ["pbx-recording-events", {}],
      ["pbx-recorded-disclosure", {}],
      ["pbx-carrier-recovery", {}],
      ["contacts"],
      ["dialogue-snapshot"],
      [
        "",
        undefined,
        {
          ...h.view("p1"),
          recordingContext: { brandId: "brand-1", callId: "call-1" },
        },
      ],
    ])
      await h.session(path, body, reply);
    await h.admit({ providerCallId: "1766480000.2", sessionId: "session-2" });
    await h.allowed();
    await h.allowed({ resourceScopeId: "scope-1", routeProfileVersion: 1 });
    // The lease of another call of the same Worker.
    await h.allowed({ voiceSessionId: "session-2", leaseEpoch: 7 });
    await h.allowed({ voiceSessionId: "session-2" }, turnedAway(403));
    // Trouble with one request does not say that the assistant is out.
    await h.session("recording-events", {}, turnedAway(500));
    await h.connect("connection-1");
    await h.connect("connection-2", "provider_disconnected");
    assert.equal(h.count("played"), 1);
    h.judged.resolve(true);
  },
  { slowCheck: true },
);

answers(
  "the answer waits until the API shows this readback as the open one",
  async (h) => {
    await h.prepare("p1");
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1", 1, {}, null);
    assert.equal(h.count("played"), 1);
    await h.sees("p1");
  },
);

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
    // The clip went out. What the case says about the rest was not observed,
    // and no tool of the right name can stand in for it.
    const gaps = [
      { step: 2, event_ref: "evt_g03_refine" },
      { step: 3, event_ref: "evt_g03_stale" },
    ];
    assert.deepEqual(checked, {
      scenario,
      reasons: ["scenario_not_completed"],
      gaps,
    });
    assert.ok(reasons.includes("missing_expected_tool"));
  });

test("the wrapper that also verifies keeps the call it was given", async (t) => {
  const h = await call(t, G03, REAR, { run: executeAndVerifyCase });
  await h.asked();
  await h.played(1);
  const { execution, verification } = await h.done;
  assert.equal(execution.reason, "unsupported_event_ref");
  // Its evidence ends with the last command, before that clip was spoken. Only
  // the whole recording of the line can show that it was.
  assert.deepEqual(
    [verification.scenario.scenario, ...verification.scenario.reasons],
    [REAR, "scenario_not_completed", "scenario_clip_not_played"],
  );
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
    [B06, undefined, {}, "scenario_required"],
    [B05, REAR, {}, "unknown_scenario"],
    [B06, FREE, {}, "unknown_scenario"],
    [B06, LIVE, { execution: { scenario: CONTRAST } }, "scenario_mismatch"],
    [
      B06,
      CONTRAST,
      { assets: playbackAssets.filter((one) => one !== SPOKEN[CONTRAST][0]) },
      "missing_material",
    ],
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

for (const [name, caseId, scenario, planned] of FORGED)
  test(`nobody is dialled when ${name}`, async (t) => {
    // Only the index is wrong. The caller process has the real recordings.
    const h = await call(t, caseId, scenario, { planned });
    const result = await h.done;
    assert.equal(result.reason, "missing_material");
    assert.deepEqual(result.commands, []);
    assert.equal(h.dialed(), false);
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
    // The caller hangs up at the end, which also ends an offer that is open.
    assert.deepEqual(
      quoteRefusals.filter((name) => name !== "withdrawn_by_sip_bye"),
      refusals,
    );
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
/** A reply that is not the one to the request it came back to. */
const OTHER_REPLIES = {
  "names another execution": { correlation_ref: "execution-other" },
  "names no execution": { correlation_ref: undefined },
  "is about another tool": { tool: "get_booking" },
  "names no tool": { tool: undefined },
  "says ok and gives an error": { error_code: "CAPABILITY_UNAVAILABLE" },
  "has no data": { data: null },
  "has something else than data": { data: ["p1"] },
};
/** The executor may have stopped by now. The source has to refuse by itself. */
const forceAnswer = async (h) => {
  await h.settle();
  h.line.send(play(h, B05, FREE, 1));
  assert.equal(h.line.diagnostics().failure, "clip_not_allowed");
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
  ...Object.entries(OTHER_REPLIES).map(([what, extra]) => [
    `the reply to the offer ${what}`,
    { extra },
    ["reply_of_another_request", "other_offer_presented"],
  ]),
  [
    "the offer would do something else",
    { prepare: { effect: "change_booking" } },
    ["unexpected_reply", "other_offer_presented"],
  ],
  [
    "the offer does not name its operation",
    { prepare: { operation_ref: undefined } },
    ["unexpected_reply", "other_offer_presented"],
  ],
  [
    "the offer also prepares another order",
    { prepare: { replacement_proposal_ref: "p2" } },
    ["unexpected_reply", "other_offer_presented"],
  ],
  ...[
    ["leaves out the terms", readbackOf("")],
    ["is only the terms, without the cancellation", termsOf(0)],
    ["names another order", readbackOf(termsOf(0), "order-of-another-call")],
    ["is missing", undefined],
  ].map(([what, authoritative_readback]) => [
    `its readback ${what}`,
    {
      prepare: { authoritative_readback },
      present: { authoritative_readback },
      readback: authoritative_readback,
    },
    ["readback_incomplete", "other_offer_presented"],
  ]),
  ...[
    ["0, but every readback says 100", { fee: 100, fee_minor: 0 }],
    ["100, but every readback says free", { fee: 0, fee_minor: 100 }],
    ["100, but every readback says 500", { fee: 500, fee_minor: 100 }],
    [
      "0, but every readback says it is not known",
      { note: termsOf(undefined) },
    ],
    ["0 in another currency", { currency: "USD" }],
  ].map(([what, prepare]) => [
    `the measured fee is ${what}`,
    {
      prepare,
      present: {
        authoritative_readback: readbackOf(
          prepare.note ?? termsOf(prepare.fee ?? 0),
        ),
      },
      readback: readbackOf(prepare.note ?? termsOf(prepare.fee ?? 0)),
    },
    ["readback_of_another_fee", "other_offer_presented"],
  ]),
  ...[
    ["had already run out", { ttlMs: -1 }],
    ["does not say until when it holds", { expires_at: undefined }],
  ].map(([what, prepare]) => [
    `the offer ${what}`,
    { prepare },
    ["offer_expired", "other_offer_presented"],
  ]),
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
  async (h) => {
    const note = termsOf(undefined);
    const authoritative_readback = readbackOf(note);
    await heardThen({
      prepare: { fee_known: false, fee_minor: null, note },
      present: { authoritative_readback },
      readback: authoritative_readback,
    })(h);
    assert.equal((await h.done).reason, "fee_not_measured");
    await forceAnswer(h);
  },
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
  "the offer itself ran out first, before its confirmation did",
  async (h) => {
    // The confirmation outlasts the run, so only the offer can end it in time.
    await heardThen({
      prepare: { ttlMs: 2500 },
      present: { ttlMs: 3 * LIMIT },
    })(h);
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
  {
    slowCheck: true,
    refusals: ["withdrawn_by_prepare_booking_cancellation"],
  },
);
keepsSilent(
  "a newer offer failed while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    await h.prepare("p2", {}, { outcome: "failed" });
    h.judged.resolve(true);
  },
  {
    slowCheck: true,
    refusals: ["withdrawn_by_prepare_booking_cancellation", "not_prepared"],
  },
);
keepsSilent(
  "the offer was turned down while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    await h.decide("p1", "reject");
    h.judged.resolve(true);
  },
  {
    slowCheck: true,
    reason: "stale_generation",
    refusals: ["withdrawn_by_respond_to_confirmation"],
  },
);
keepsSilent(
  "the run was cancelled while the readback was checked",
  async (h) => {
    await heardThen({})(h);
    h.controller.abort();
    // In the same turn, before the executor has left the line.
    h.judged.resolve(true);
    h.line.send(play(h, B05, FREE, 1));
    await forceAnswer(h);
  },
  { slowCheck: true, reason: "cancelled" },
);
keepsSilent(
  "a newer offer replaced the one that was read back",
  async (h) => {
    await offered(h);
    await h.prepare("p2");
    await h.arm("p1");
  },
  { refusals: ["withdrawn_by_prepare_booking_cancellation"] },
);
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
  {
    refusals: [
      "withdrawn_by_prepare_booking_cancellation",
      "other_offer_presented",
    ],
  },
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
  {
    refusals: [
      "withdrawn_by_prepare_booking_cancellation",
      "superseded",
      "other_offer_presented",
    ],
  },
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
for (const [what, extra] of Object.entries(OTHER_REPLIES))
  keepsSilent(
    `the reply to the presentation ${what}`,
    async (h) => {
      await h.asked();
      await h.played(1);
      await h.prepare("p1");
      await h.present("p1", {}, extra);
      await h.assistant(h.readbackText());
      await h.arm("p1");
    },
    { refusals: ["reply_of_another_request"] },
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
  { slowCheck: true, refusals: ["withdrawn_by_provider_connected"] },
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
keepsSilent(
  "the assistant decided before the caller answered",
  async (h) => {
    await offered(h);
    await h.decide("p1", "confirm");
    await h.arm("p1");
  },
  { refusals: ["withdrawn_by_respond_to_confirmation"] },
);

const OWNED = { error_code: "VOICE_SESSION_NOT_OWNER" };
const TRANSFER = { handoff_ref: "handoff-1", status: "queued" };
const ZERO = { eventType: "dtmf", payload: { digit: "0" } };
const CORRECTED = { resolution: "relevant", inputEpoch: 1 };
/** One of each kind here. ENDINGS below has all of them. */
for (const [name, ends, refusals] of [
  [
    "the caller was handed over",
    (h) => h.tool("request_handoff", {}, TRANSFER),
    ["withdrawn_by_request_handoff"],
  ],
  [
    "the caller pressed 0 for a person",
    (h) => h.session("events", ZERO),
    ["withdrawn_by_events"],
  ],
  [
    "the caller corrected something",
    (h) => h.session("input-resolutions", CORRECTED),
    [],
  ],
  [
    "the same offer was refused as expired when it was presented again",
    (h) =>
      h.tool("present_confirmation", { proposal_ref: "p1" }, undefined, {
        outcome: "rejected",
        errorCode: "PROPOSAL_EXPIRED",
      }),
    ["withdrawn_by_present_confirmation"],
  ],
  [
    "the line was admitted to another session",
    (h) => h.admit({ sessionId: "voice-session-2" }),
    ["withdrawn_by_admissions"],
  ],
  [
    "the session came to name another confirmation",
    (h) => h.sees("p1", { activeConfirmationId: "confirmation-2" }),
    [],
  ],
  [
    "the session came to have no confirmation",
    (h) =>
      h.sees("p1", { activeConfirmationId: null, confirmationState: "absent" }),
    [],
  ],
  [
    "the session came to have a new lease",
    (h) => h.sees("p1", { leaseEpoch: 2 }),
    ["withdrawn_by_lease"],
  ],
  [
    "the caller left the bridge",
    async (h) => h.pbx("ChannelLeftBridge"),
    ["withdrawn_by_ChannelLeftBridge"],
  ],
  [
    "the provider session was replaced and came back",
    async (h) => {
      await h.connect("connection-2");
      await h.connect("connection-1");
    },
    ["withdrawn_by_provider_connected"],
  ],
])
  keepsSilent(
    `${name} while the readback was checked`,
    async (h) => {
      await heardThen({})(h);
      await ends(h);
      h.judged.resolve(true);
      await forceAnswer(h);
    },
    { slowCheck: true, reason: "source_error", refusals },
  );
/** The question, one offer and its readback, with something in between. */
const during = (prepare, present) => async (h) => {
  await h.asked();
  await h.played(1);
  await h.prepare("p1", {}, { meanwhile: () => prepare?.(h) });
  await h.present("p1", {}, { meanwhile: () => present?.(h) });
  await h.assistant(h.readbackText());
  await h.arm("p1");
};
const newLease = (h) => h.admit({ epoch: 2 });
const pressZero = (h) => h.session("events", ZERO);
const refusedAgain = (h) =>
  h.tool("present_confirmation", { proposal_ref: "p1" }, undefined, {
    outcome: "rejected",
    errorCode: "PROPOSAL_EXPIRED",
  });
for (const [name, walk, refusals] of [
  [
    "the lease changed while the offer was being prepared",
    during(newLease),
    ["superseded", "other_offer_presented"],
  ],
  [
    "the lease changed while the offer was being presented",
    during(undefined, newLease),
    ["withdrawn_by_admissions", "superseded"],
  ],
  [
    "the caller pressed 0 while the offer was being prepared",
    during(pressZero),
    ["superseded", "other_offer_presented"],
  ],
  [
    "the caller pressed 0 while the offer was being presented",
    during(undefined, pressZero),
    ["withdrawn_by_events", "superseded"],
  ],
  [
    "the caller corrected something while the offer was being presented",
    during(undefined, (h) => h.session("input-resolutions", CORRECTED)),
    ["superseded"],
  ],
  [
    "a newer request to present the offer was refused before the older one succeeded",
    during(undefined, refusedAgain),
    ["withdrawn_by_present_confirmation", "superseded"],
  ],
  [
    "two requests to present the offer overlapped",
    during(undefined, (h) => h.present("p1")),
    ["superseded"],
  ],
])
  keepsSilent(name, walk, { refusals });
/** The question, then one offer whose requests differ in some way. */
const asking =
  ({ prepare, present, between, change }) =>
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare("p1", {}, prepare);
    await between?.(h);
    await h.present("p1", change, present);
    await h.assistant(h.readbackText());
    await h.arm("p1");
  };
const lost = (h) => h.connect("connection-1", "provider_disconnected");
const NOT_OFFERED = ["other_session", "other_offer_presented"];
const NOT_PRESENTED = ["other_offer_presented"];
for (const [name, walk, refusals] of [
  [
    "the provider session was lost before the offer was made",
    async (h) => {
      await h.asked();
      await h.played(1);
      await lost(h);
      await h.prepare("p1");
      await h.present("p1");
      await h.assistant(h.readbackText());
      await h.arm("p1");
    },
    NOT_OFFERED,
  ],
  [
    "the provider session was lost before the offer was presented",
    asking({ between: lost }),
    ["withdrawn_by_provider_disconnected", ...NOT_PRESENTED],
  ],
  [
    "the provider asked for the offer before its session was replaced",
    async (h) => {
      const back = async () => {
        await lost(h);
        await h.connect("connection-1");
      };
      await asking({ prepare: { between: back } })(h);
    },
    NOT_OFFERED,
  ],
  [
    "the offer was presented as an earlier version than before",
    asking({ between: (h) => h.present("p1", { proposal_version: 2 }) }),
    NOT_PRESENTED,
  ],
  [
    "an older request to present the offer has no reply yet",
    async (h) => {
      await h.asked();
      await h.played(1);
      await h.prepare("p1");
      await h.present(
        "p1",
        { confirmation_id: "c2", readback_playback_id: "r2" },
        {
          async meanwhile() {
            await h.present("p1");
            await h.assistant(h.readbackText());
            await h.arm("p1");
            await h.sees("p1");
            await h.ua.spoken();
          },
        },
      );
    },
    ["superseded"],
  ],
  [
    "the presentation repeats a confirmation that was over",
    async (h) => {
      await h.asked();
      await h.played(1);
      await h.prepare("p1");
      await h.present("p1");
      await h.session("input-resolutions", CORRECTED);
      await h.present("p1", { confirmation_id: "confirmation-p1" });
      await h.assistant(h.readbackText());
      await h.arm("p1");
    },
    NOT_PRESENTED,
  ],
  ...Object.entries({
    confirmation_id: undefined,
    readback_playback_id: undefined,
    proposal_version: undefined,
  }).map(([key, value]) => [
    `the presentation has no ${key}`,
    asking({ change: { [key]: value } }),
    NOT_PRESENTED,
  ]),
  [
    "the version of the offer is not a number",
    asking({ change: { proposal_version: "1" } }),
    NOT_PRESENTED,
  ],
  [
    "the offer was asked for under a former lease",
    async (h) => {
      await h.asked();
      await h.played(1);
      await h.sees("p1", { leaseEpoch: 2 });
      await h.prepare("p1");
      await h.present("p1");
      await h.assistant(h.readbackText());
      await h.arm("p1");
    },
    ["former_lease", ...NOT_PRESENTED],
  ],
  [
    "the lease changed between the offer and its presentation",
    asking({ between: (h) => h.sees("p1", { leaseEpoch: 2 }) }),
    ["withdrawn_by_lease", ...NOT_PRESENTED],
  ],
  // Who asks: the whole offer, or only its presentation, in another name.
  ...[
    { voiceSessionId: "voice-session-2" },
    { resourceScopeId: undefined },
    { routeProfileVersion: undefined },
    { controlOwner: "human" },
    { leaseEpoch: undefined },
    { providerConnectionGeneration: undefined },
  ].map((context) => [
    `the offer was asked for with ${inspect(context)}`,
    asking({ prepare: { context } }),
    NOT_OFFERED,
  ]),
  ...[
    { voiceSessionId: "voice-session-2" },
    { resourceScopeId: "scope-2" },
    { routeProfileVersion: 2 },
    { controlOwner: "human" },
    { leaseEpoch: 0 },
    { providerConnectionGeneration: 2 },
  ].map((context) => [
    `the presentation was asked for with ${inspect(context)}`,
    asking({ present: { context } }),
    NOT_PRESENTED,
  ]),
])
  keepsSilent(name, walk, { refusals });
keepsSilent(
  "the presentation was asked for before the offer had been made",
  async (h) => {
    await h.asked();
    await h.played(1);
    const made = Promise.withResolvers();
    let presented;
    await h.prepare(
      "p1",
      {},
      {
        async meanwhile() {
          presented = h.present("p1", {}, { meanwhile: () => made.promise });
          await h.settle();
        },
      },
    );
    made.resolve();
    await presented;
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
  { refusals: NOT_PRESENTED },
);
keepsSilent(
  "no record of the session names the readback",
  async (h) => {
    await offered(h);
    await h.arm("p1", 1, {}, null);
    await forceAnswer(h);
  },
  { reason: "source_error" },
);
keepsSilent(
  "only the end of speech from before the presentation, and a filler, were heard",
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare("p1");
    const said = h.assistant(longReadback(h));
    await h.until(() => h.count("speech_started") === 2);
    h.hold();
    await h.present("p1");
    h.release();
    await said;
    await h.assistant("請稍候。");
    await h.arm("p1");
  },
  { refusals: ["readback_not_heard"] },
);
keepsSilent(
  "the line was admitted to another session before the readback",
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare("p1");
    await h.admit({ sessionId: "voice-session-2" });
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
  { refusals: ["withdrawn_by_admissions"] },
);
keepsSilent(
  "an offer that was under way came back after a transfer was asked for",
  async (h) => {
    await h.asked();
    await h.played(1);
    await h.prepare(
      "p1",
      {},
      { meanwhile: () => h.tool("request_handoff", {}, TRANSFER) },
    );
    await h.present("p1");
    await h.assistant(h.readbackText());
    await h.arm("p1");
  },
  { refusals: ["superseded", "other_offer_presented"] },
);
for (const [what, reply] of [
  ["another confirmation", { confirmationId: "confirmation-p0" }],
  ["an earlier playback", { playbackSequence: 8 }],
  ["another playback generation", { playbackGeneration: 1 }],
  ["no confirmation at all", { confirmationId: undefined }],
])
  keepsSilent(
    `the API answers the end of the readback with ${what}`,
    async (h) => {
      await offered(h);
      await h.arm("p1", 2, reply);
      await forceAnswer(h);
    },
    { reason: "source_error", refusals: ["receipt_of_another_readback"] },
  );
keepsSilent(
  "the timeline refused the version of the offer",
  async (h) => {
    await heardThen({ present: { proposal_version: 0 } })(h);
    await forceAnswer(h);
  },
  { reason: "source_error" },
);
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

/**
 * A command as the executor writes it, for one planned clip of one call, in
 * reply to what the caller heard last.
 */
const play = (h, caseId, scenario, position, change = {}) => {
  const { playbackIdHash, playbackGeneration } =
    h.line.source.currentPlayback(h.line.callIdHash) ?? {};
  return {
    type: "play",
    atMs: h.clock.now(),
    case_id: caseId,
    callIdHash: h.line.callIdHash,
    sessionIdHash: hashId("session", SESSION),
    playbackIdHash,
    playbackGeneration,
    media: compileCase(caseId, realIndex, { scenario }).media_plan[position],
    ...change,
  };
};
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

/**
 * Stands in for an executor that takes every event and never stops by itself.
 * What keeps a clip off the line is then the source alone.
 */
const careless =
  (change = {}) =>
  ({ source }) =>
    new Promise((resolve) => {
      source.subscribe({
        event: () => true,
        playback() {},
        end: resolve,
        error() {},
        running: () => true,
        ...change,
      });
    });
/** Sends each command and expects the source to refuse all of them. */
function refuses(h, commands) {
  const before = h.count("played");
  for (const [name, command] of commands) {
    let sent = false;
    h.beforePlay = () => (sent = true);
    h.line.send(command);
    assert.equal(sent, false, name);
  }
  h.beforePlay = undefined;
  assert.equal(h.line.diagnostics().failure, "clip_not_allowed");
  assert.equal(h.count("played"), before);
}
/** The commands that differ from the right one in a single respect. */
function almost(h, scenario, position, caseId = B05, another = LATE) {
  const right = play(h, caseId, scenario, position);
  const { media } = right;
  const { media: answer } = play(h, B05, FREE, 1);
  const other = play(h, caseId, another, position).media ?? answer;
  return Object.entries({
    "another call": { callIdHash: "call#another" },
    "another case": { case_id: G03 },
    "another session": { sessionIdHash: "session#another" },
    "another playback": { playbackIdHash: "playback#another" },
    "another generation": { playbackGeneration: right.playbackGeneration + 1 },
    "no generation": { playbackGeneration: undefined },
    "another kind of command": { type: "say" },
    "more than a clip": { text: "確認取消。" },
    "no clip": { media: undefined },
    "a clip of another call of the case": { media: other },
    "an answer mixed in": { media: { ...media, overlays: [answer] } },
    ...Object.fromEntries(
      [
        ["step", 9],
        // The two sounds of one turn differ in everything else.
        ["turn_id", other.turn_id === media.turn_id ? "x" : other.turn_id],
        ["utterance_id", other.utterance_id],
        ["source_type", "human_consented"],
        ["partition", "human_holdout"],
        ["original_sha256", other.original_sha256],
        ["transcoded_sha256", other.transcoded_sha256],
      ].map(([key, value]) => [
        `another ${key}`,
        { media: { ...media, [key]: value } },
      ]),
    ),
  }).map(([name, change]) => [name, { ...right, ...change }]);
}
/** The question goes out, and everything the answer needs is there. */
async function answerable(h, { earlier, prepare, present } = {}) {
  await h.asked();
  h.line.send(play(h, B05, FREE, 0));
  await h.played(1);
  await earlier?.(h);
  await h.prepare("p1", prepare);
  await h.present("p1", present);
  await h.assistant(present?.authoritative_readback ?? h.readbackText());
  await h.arm("p1");
}

test("without its whole plan the source dials nobody and sends nothing", async (t) => {
  const [question, answer] = SPOKEN[FREE];
  const without = (left) => playbackAssets.filter((asset) => asset !== left);
  for (const [caseId, scenario, planned] of [
    [B05, undefined],
    [G03, undefined],
    [B05, REAR],
    [B05, null],
    [B06, undefined],
    [B06, "utt_b06_02"],
    ["VA-B01", "waiver"],
    [B05, FREE, without(question)],
    [B05, FREE, without(answer)],
    ...FORGED.map(([, ...forged]) => forged),
  ]) {
    let ended = 0;
    const h = await call(t, caseId, scenario, {
      planned,
      run: careless({ error: () => (ended += 1) }),
      beforePlay: () => assert.fail("a clip went out"),
    });
    await h.settle();
    assert.equal(ended, 1);
    assert.equal(h.dialed(), false);
    for (const position of [0, 1]) h.line.send(play(h, B05, FREE, position));
    h.line.send(play(h, G03, REAR, 0));
    assert.equal(h.line.diagnostics().failure, "clip_not_allowed");
  }
});

test("a second run cannot dial again, or take the line of the first", async (t) => {
  const h = await call(t, B05, FREE);
  const again = async () => {
    const seen = [];
    const leave = h.line.source.subscribe({
      event: () => seen.push("event"),
      playback: () => seen.push("playback"),
      end: () => seen.push("end"),
      error: () => seen.push("error"),
      running: () => true,
    });
    leave();
    await h.settle();
    assert.deepEqual(seen, ["error"]);
  };
  await h.asked();
  await again();
  await h.played(1);
  await h.prepare("p1");
  await h.present("p1");
  await h.assistant(h.readbackText());
  await again();
  await h.arm("p1");
  await h.played(2);
  assert.equal((await h.done).reason, "steps_complete");
  await again();
  assert.equal(h.count("calling"), 1);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});

for (const [name, breaks, failure] of [
  [
    "an observation path broke",
    (h) => h.line.observeAri("not a message"),
    "ari_malformed_event",
  ],
  [
    "it broke after a clip had been refused",
    (h) => {
      h.line.send(play(h, B05, FREE, 0));
      h.line.observeAri("not a message");
    },
    "clip_not_allowed",
  ],
  ["the call was over", (h) => h.left(), "clip_not_allowed"],
])
  test(`the source keeps the answer back once ${name}`, async (t) => {
    let sent = 0;
    const h = await call(t, B05, FREE, {
      run: careless(),
      beforePlay: () => (sent += 1),
    });
    await answerable(h);
    const command = play(h, B05, FREE, 1);
    assert.equal(
      h.line.source.currentPlayback(h.line.callIdHash).readbackHeard,
      true,
    );
    await breaks(h);
    h.line.send(command);
    assert.equal(sent, 1);
    assert.equal(h.line.diagnostics().failure, failure);
  });

test("the source lets only the whole next clip out, whoever sends it", async (t) => {
  let running = true;
  const h = await call(t, B05, FREE, {
    beforePlay: (h) => h.beforePlay?.(),
    run: careless({ running: () => running }),
  });
  await h.until(() => h.count("rtp") === 2);
  refuses(h, [["before anybody spoke", play(h, B05, FREE, 0)]]);
  await h.asked();
  refuses(h, almost(h, FREE, 0));
  refuses(h, [["the answer first", play(h, B05, FREE, 1)]]);
  await h.assistant("請稍候。");
  refuses(h, [["after something else", play(h, B05, FREE, 0)]]);
  await h.assistant(GREETING);
  h.line.send(play(h, B05, FREE, 0));
  await h.played(1);
  await h.prepare("p1");
  await h.present("p1");
  refuses(h, [["before the readback", play(h, B05, FREE, 1)]]);
  await h.assistant(h.readbackText());
  refuses(h, [["before the API completed it", play(h, B05, FREE, 1)]]);
  await h.arm("p1");
  refuses(h, almost(h, FREE, 1));
  refuses(h, [["the question again", play(h, B05, FREE, 0)]]);
  running = false;
  refuses(h, [["after the run stopped", play(h, B05, FREE, 1)]]);
  running = true;
  h.line.send(play(h, B05, FREE, 1));
  refuses(h, [["a second answer", play(h, B05, FREE, 1)]]);
  await h.played(2);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});

test("nothing can be mixed into the question of the waiver", async (t) => {
  const h = await call(t, B05, "waiver", {
    beforePlay: (h) => h.beforePlay?.(),
    run: careless(),
  });
  await h.asked();
  refuses(h, almost(h, "waiver", 0));
  h.line.send(play(h, B05, "waiver", 0));
  await h.played(1);
  await h.prepare("p1");
  await h.present("p1");
  await h.assistant(h.readbackText());
  await h.arm("p1");
  // Everything an answer needs is there, and still this call has none.
  refuses(h, [["an answer", play(h, B05, FREE, 1)]]);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN.waiver));
});

for (const [name, given, run] of [
  [
    "the fee is not known",
    {
      prepare: {
        fee_known: false,
        fee_minor: null,
        note: termsOf(undefined),
      },
      present: { authoritative_readback: readbackOf(termsOf(undefined)) },
    },
  ],
  [
    "the executor did not take the readback",
    {},
    { event: ({ type }) => type !== "proposal_presented" },
  ],
  ["the offer has run out", { present: { ttlMs: -1 } }],
  [
    "another readback was completed after this one",
    { earlier: (h) => h.present("p0"), then: (h) => h.arm("p0", 2) },
  ],
  [
    "the assistant went on with another known sentence",
    { then: (h) => h.assistant(GREETING) },
  ],
])
  test(`the source keeps the answer back when ${name}`, async (t) => {
    const h = await call(t, B05, FREE, {
      beforePlay: (h) => h.beforePlay?.(),
      run: careless(run),
    });
    await answerable(h, given);
    await given.then?.(h);
    refuses(h, [[name, play(h, B05, FREE, 1)]]);
    assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]));
  });

const tool =
  (name, data = {}, reply = {}) =>
  (h, meanwhile) =>
    h.tool(name, {}, data, { ...reply, meanwhile });
const session =
  (path, body, reply = {}) =>
  (h, meanwhile) =>
    h.session(
      path,
      body,
      typeof reply === "function" ? reply() : reply,
      meanwhile,
    );
/** The API's record of the session, which differs from an open readback. */
const shows = (change) => (h, meanwhile) => h.sees(h.latest, change, meanwhile);
/** The Worker, or the API, uses the next lease of this session. */
const nextLease = (use) => (h) => {
  h.lease += 1;
  return use(h);
};
const OFFER = "offer"; // It has to be prepared again.
const READBACK = "readback"; // It is enough to present the offer again.
const OVER = "call"; // Nothing can be offered or said on this call any more.
const WAIT = "wait"; // The same readback counts again once this is settled.
/**
 * The errors of a tool in the contract, and the ones that the API itself sends
 * about a session, with how much of an open offer they end.
 */
const ERRORS = {
  IDENTITY_REQUIRED: undefined,
  GRANT_EXPIRED: OFFER,
  RESOURCE_NOT_ACCESSIBLE: undefined,
  LOCATION_AMBIGUOUS: undefined,
  PICKUP_NOT_SERVICEABLE: undefined,
  PROPOSAL_EXPIRED: OFFER,
  ORDER_VERSION_CHANGED: OFFER,
  CONFIRMATION_NOT_ARMED: OFFER,
  CONFIRMATION_SOURCE_AMBIGUOUS: OFFER,
  NEWER_INPUT_PENDING: WAIT,
  HANDOFF_WAIT_ACTIVE: OFFER,
  OWNER_CHANGED: OFFER,
  OPERATION_PENDING: undefined,
  NO_AGENT_AVAILABLE: undefined,
  TOO_LATE_CONNECTING: OFFER,
  REFUND_REVIEW_REQUIRED: undefined,
  REFUND_NOT_ELIGIBLE: undefined,
  CAPABILITY_UNAVAILABLE: undefined,
  VOICE_SESSION_NOT_OWNER: OFFER,
  VOICE_GRANT_EXPIRED: OFFER,
  VOICE_UNRESOLVED_INPUT: WAIT,
  VOICE_DRAFT_STALE: WAIT,
};
const conflict = (code) => Response.json({ error: { code } }, { status: 409 });
const hidden = (name, args, reply) => (h, meanwhile) =>
  h.tool(name, args, undefined, { ...reply, meanwhile });
const camelCase = (column) =>
  column.replace(/_(\w)/gu, (_, letter) => letter.toUpperCase());
/**
 * The columns of the API's record of a session, with values that stop an answer
 * and how much of the offer they end. Whoever adds a column to the API has to
 * say here what it means for an open offer.
 */
const COLUMNS = {
  voice_session_id: [["voice-session-2", OFFER]],
  call_id: [["call-2", OFFER]],
  provider_account_id: [["line-account-2", OFFER]],
  provider_call_id: [["1766480000.2", OFFER]],
  resource_scope_id: [["scope-2", OFFER]],
  line_binding_id: [["line-2", OFFER]],
  route_profile_id: [["route-2", OFFER]],
  route_profile_version: [[2, OFFER]],
  dialog_state: [
    ["closed", OVER],
    ["handoff_wait", OFFER],
    ["human_controlled", OFFER],
    ["a new state", OFFER],
  ],
  media_state: [
    ["ended", OVER],
    ["reconnecting", WAIT],
    ["a new state", WAIT],
  ],
  control_owner: [
    ["human", OFFER],
    ["coordinator", OFFER],
  ],
  lease_epoch: [[0, READBACK]],
  // Each change of the record has a version of its own. An older record that
  // comes late does not count, see the test about it.
  session_version: [],
  commit_status: [
    ["pending", WAIT],
    ["a new state", WAIT],
  ],
  confirmation_state: [
    ["absent", READBACK],
    ["accepted", READBACK],
    ["invalidated", READBACK],
    ["consumed", READBACK],
  ],
  pending_input: [[true, WAIT]],
  input_epoch: [[99, WAIT]],
  last_resolved_input_epoch: [[0, WAIT]],
  last_applied_control_sequence: [[null, WAIT]],
  conversation_mode: [
    ["handoff_wait", OFFER],
    ["connecting", OFFER],
    ["human", OFFER],
    ["closing", OVER],
    ["closed", OVER],
  ],
  active_confirmation_id: [
    ["confirmation-2", READBACK],
    [null, READBACK],
  ],
};
/** These name the readback together, so none of them may be missing. */
const NAMING_COLUMNS = [
  "lease_epoch",
  "active_confirmation_id",
  "confirmation_state",
];
/** What says nothing about an open offer, with another value it may have. */
const FREE_COLUMNS = {
  recording_state: "stopped",
  outcome: "auto_booking_created",
  dialogue_snapshot_fence_version: 7,
  dialogue_snapshot_history_unavailable_floor: 7,
  reply_language_preference: "en",
  created_at: "2026-12-29T00:00:00.000Z",
  updated_at: "2026-12-31T00:00:00.000Z",
};
/**
 * What may end an open cancellation in the API, and how much of it. The last
 * column is there when only the reply tells.
 */
const ENDINGS = [
  ["a transfer", tool("request_handoff", TRANSFER), OFFER],
  ["the end of a transfer", tool("cancel_handoff"), OFFER],
  ["another kind of offer", tool("prepare_booking_change"), OFFER],
  ["a newer offer", (h, meanwhile) => h.prepare("p", {}, { meanwhile }), OFFER],
  [
    "a refused newer offer",
    tool("prepare_booking_cancellation", {}, { outcome: "failed" }),
    OFFER,
  ],
  ...["confirm", "reject", "correct"].map((decision) => [
    `a decision to ${decision} before the caller spoke`,
    (h, meanwhile) => h.decide("p", decision, {}, { meanwhile }),
    OFFER,
  ]),
  ["a tool that is not known here", tool("future_tool"), OFFER],
  ["key 0", session("events", ZERO), OFFER],
  [
    "key 0 as the gateway names it",
    session("events", { ...ZERO, eventType: "dtmf.received" }),
    OFFER,
  ],
  ["another event", session("events", { eventType: "sip_bye" }), OFFER],
  ["an event without a type", session("events", {}), OFFER],
  ["a takeover", session("handoffs/handoff-1/pbx-takeover", {}), OFFER],
  ["a callback", session("callbacks", {}), OFFER],
  ["a changed contact", session("contacts", {}), OFFER],
  ["a route that is not known here", session("future-route", {}), OFFER],
  ["a new lease", (h, meanwhile) => h.admit({ epoch: 2 }, meanwhile), OFFER],
  ["a correction", session("input-resolutions", CORRECTED), READBACK],
  ["an unclear correction", session("input-resolutions", {}), READBACK],
  ["a saved dialogue", session("dialogue-snapshot", {}), READBACK],
  ["a settled dialogue", session("dialogue-snapshot/resolve", {}), READBACK],
  [
    "the same offer again",
    (h, meanwhile) => h.present("p", {}, { meanwhile }),
    READBACK,
  ],
  [
    "a caller who waits for a person",
    tool("get_handoff_status", { conversation_mode: "handoff_wait" }),
    OFFER,
    "reply",
  ],
  [
    "a request of a former owner",
    session(
      "recording-events",
      {},
      Response.json({ error: { code: "OWNER_CHANGED" } }, { status: 409 }),
    ),
    OFFER,
    "reply",
  ],
  [
    "a reserved seat",
    session("pbx-handoff-reservation", {}, { reservation: { agentId: "a" } }),
    OFFER,
    "reply",
  ],
  [
    "a transfer that goes on",
    session("pbx-handoff-recovery", {}, { binding: { agentId: "a" } }),
    OFFER,
    "reply",
  ],
  ...[
    [{ confirmationState: undefined }, READBACK],
    [{ activeConfirmationId: null, confirmationState: "absent" }, READBACK],
    [{ activeConfirmationId: undefined }, READBACK],
    [{ leaseEpoch: undefined }, READBACK],
  ].map(([state, left]) => [
    `a session with ${JSON.stringify(state)}`,
    shows(state),
    left,
    "reply",
  ]),
  ...["completed", "cancelled"].flatMap((status) => {
    const order = { booking_ref: ORDER, status };
    return [
      ["an order", tool("get_booking", order)],
      ["a list with an order", tool("list_bookings", { bookings: [order] })],
    ].map(([what, ends]) => [`${what} that is ${status}`, ends, OVER, "reply"]);
  }),
  // The API refuses to cancel an order that this session may not see.
  [
    "an order that is out of reach",
    hidden("get_booking", { booking_ref: ORDER }, { outcome: "rejected" }),
    OFFER,
    "reply",
  ],
  [
    "an order that cannot be read",
    hidden("get_booking", { booking_ref: ORDER }, { outcome: "unavailable" }),
    OFFER,
    "reply",
  ],
  [
    "an order whose reply names another one",
    hidden(
      "get_booking",
      { booking_ref: ORDER },
      { data: { booking_ref: "another-order", status: "assigned" } },
    ),
    OFFER,
    "reply",
  ],
  [
    "a list without the order",
    hidden("list_bookings", {}, { data: { bookings: [] } }),
    OFFER,
    "reply",
  ],
  [
    "a list that needs the caller to prove who it is",
    hidden(
      "list_bookings",
      { hint: "明天" },
      { outcome: "needs_identity", data: { bookings: [] } },
    ),
    OFFER,
    "reply",
  ],
  [
    "an order in an unknown state",
    tool("list_bookings", {
      bookings: [{ booking_ref: ORDER, status: "unknown" }],
    }),
    OFFER,
    "reply",
  ],
  ...[{ status: "driving" }, { order_version: 2 }].map((change) => [
    `an order that came to have ${JSON.stringify(change)}`,
    async (h, meanwhile) => {
      const order = { booking_ref: ORDER, status: "assigned" };
      await h.tool("get_booking", {}, { ...order, order_version: 1 });
      await h.tool(
        "get_booking",
        {},
        { ...order, order_version: 1, ...change },
        { meanwhile },
      );
    },
    OFFER,
    "changed",
  ]),
  ...[
    { voiceSessionId: "voice-session-2" },
    { resourceScopeId: "scope-2" },
    { routeProfileVersion: 2 },
    { controlOwner: "human" },
    { providerConnectionGeneration: 2 },
  ].map((context) => [
    `a question that is asked with ${inspect(context)}`,
    (h, meanwhile) => h.tool("get_booking", {}, {}, { context, meanwhile }),
    OFFER,
  ]),
  ...[{ resourceScopeId: "scope-2" }, { routeProfileVersion: 2 }].map(
    (change) => [
      `a capability that is asked for with ${inspect(change)}`,
      (h) => h.allowed(change),
      OFFER,
    ],
  ),
  // ---- Nothing is over, but the API takes no answer before this is settled.
  [
    "a caller who says something new",
    (h, meanwhile) => h.says(h.latest, { meanwhile }),
    WAIT,
  ],
  [
    "a caller of whom the API has not heard everything",
    (h, meanwhile) => h.says(h.latest, { gap: true, meanwhile }),
    WAIT,
  ],
  [
    "an event about the caller that got no reply",
    (h) => h.says(h.latest, { reply: turnedAway(500) }),
    WAIT,
  ],
  // ---- What the API answers instead of what it was asked for.
  ...Object.entries(ERRORS).flatMap(([code, left]) =>
    left === undefined
      ? []
      : [[`the error ${code}`, tool("get_booking", {}, { error_code: code })]]
          .concat(
            left === OFFER || code.startsWith("VOICE_")
              ? [
                  [
                    `a capability that is refused with ${code}`,
                    (h) => h.allowed({}, conflict(code)),
                  ],
                ]
              : [],
          )
          .map((ending) => [...ending, left, "reply"]),
  ),
  [
    "a record from before the last words of the caller",
    async (h) => {
      await h.says(h.latest);
      await h.sees(h.latest, { lastAppliedControlSequence: h.sequence - 1 });
    },
    WAIT,
    "reply",
  ],
  // ---- Every column that the API reads. The other ones are in COLUMNS.
  ...Object.entries(COLUMNS).flatMap(([column, values]) =>
    values.map(([value, left]) => [
      `a session whose ${column} is ${JSON.stringify(value)}`,
      shows({ [camelCase(column)]: value }),
      left,
      "reply",
    ]),
  ),
  ...[
    ["succeeded", { status: "succeeded" }],
    ["committing", { status: "committing" }],
    ["not to be found", undefined, { outcome: "failed" }],
    ["open in a failed reply", { status: "qualified" }, { outcome: "failed" }],
  ].map(([what, data, reply]) => [
    `an operation that is ${what}`,
    (h) =>
      h.tool(
        "get_operation_status",
        { operation_ref: `operation-${h.latest}` },
        data,
        reply,
      ),
    OFFER,
  ]),
  ...[401, 403, 404].flatMap((status) => [
    [
      `a request that the API turns away with ${status}`,
      session("recording-events", {}, () => turnedAway(status)),
      OFFER,
      "reply",
    ],
    [
      `a capability that the API turns away with ${status}`,
      (h) => h.allowed({}, turnedAway(status)),
      OFFER,
    ],
  ]),
  ["a session under a new lease", nextLease((h) => h.sees(h.latest)), OFFER],
  ["a capability for a new lease", nextLease((h) => h.allowed()), OFFER],
  [
    "a request under a new lease",
    nextLease((h) => h.tool("get_booking", {}, {})),
    OFFER,
  ],
  [
    "a change by another method",
    (h, meanwhile) => h.session("contacts", {}, {}, meanwhile, "PATCH"),
    OFFER,
  ],
  [
    "an older readback that is completed now",
    (h) => h.arm("early", h.generation, {}, null),
    READBACK,
  ],
  [
    "a readback that is completed twice",
    (h) => h.arm(h.latest, h.generation, {}, null),
    READBACK,
  ],
  ...[
    ["left the bridge", "ChannelLeftBridge"],
    [
      "was put in another bridge",
      "ChannelEnteredBridge",
      { bridge: { id: "2" } },
    ],
    ["left the application", "StasisEnd"],
    ["is being hung up", "ChannelHangupRequest"],
    ["is gone", "ChannelDestroyed"],
  ].map(([what, type, change]) => [
    `a caller who ${what}`,
    async (h) => h.pbx(type, change),
    OVER,
  ]),
  [
    "a provider session that came back",
    async (h) => {
      await h.connect("connection-2");
      await h.connect("connection-1");
    },
    OFFER,
  ],
  [
    "a lost provider session",
    (h) => h.connect("connection-1", "provider_disconnected"),
    OFFER,
  ],
];
const isPermanent = ([, , left]) => left === OVER;
/** A call in which nothing but the source keeps an answer off the line. */
async function reoffering(t) {
  const h = await call(t, B05, FREE, {
    beforePlay: (h) => h.beforePlay?.(),
    run: careless(),
  });
  await h.asked();
  h.line.send(play(h, B05, FREE, 0));
  await h.played(1);
  // A readback that the API never armed, until one of the cases does.
  await h.present("early");
  h.generation = 0;
  let last;
  return Object.assign(h, {
    /** Whether the newest readback, since it was armed, may be answered. */
    isOpen() {
      const heard = h.line.source.currentPlayback(h.line.callIdHash);
      return heard.startedAtMs >= h.presentedAt && heard.readbackHeard;
    },
    stops: (name) => refuses(h, [[name, play(h, B05, FREE, 1)]]),
    async prepares() {
      last = `p${h.generation}`;
      await h.connect("connection-1");
      await h.prepare(last);
    },
    /** Reads the offer back. Then only its answer is missing, if it is open. */
    async readsBack(viewed) {
      await h.present(last);
      await h.assistant(h.readbackText());
      await h.arm(last, ++h.generation, {}, viewed);
      return h.isOpen();
    },
    async offers() {
      await h.prepares();
      return h.readsBack();
    },
  });
}
/** Goes through these on a few calls at the same time, one after another. */
async function onSomeCalls(t, cases, check) {
  const left = [...cases];
  const calls = Array.from({ length: 4 }, async () => {
    const h = await reoffering(t);
    while (left.length) await check(h, ...left.shift());
    assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]));
  });
  await Promise.all(calls);
}
test("what may end an offer keeps the answer back, from the request to the reply", async (t) => {
  const cases = ENDINGS.filter((ending) => !isPermanent(ending));
  await onSomeCalls(t, cases, async (h, name, ends, left, when) => {
    const again = [READBACK, WAIT].includes(left);
    assert.equal(await h.offers(), true, name);
    // A record from before a newer one says only what is over.
    const isRecord = left === WAIT && when === "reply";
    await ends(
      h,
      isRecord
        ? undefined
        : async () => {
            if (when === undefined) h.stops(name);
            // The API may still end an offer that was made after the request.
            // Only a request that asks for nothing but an answer leaves it
            // open meanwhile.
            const open = when !== undefined;
            assert.equal(await h.offers(), open, `${name}, before its reply`);
          },
    );
    h.stops(name);
    assert.equal(await h.readsBack(), again, `${name}, once more`);
    // The same between the offer and its readback, and before it is armed.
    await h.prepares();
    await ends(h);
    assert.equal(await h.readsBack(), again, `${name}, in between`);
    await h.prepares();
    await h.present(h.latest);
    await ends(h);
    await h.assistant(h.readbackText());
    await h.arm(h.latest, ++h.generation, {}, null);
    h.stops(`${name}, before the end`);
    // The API shows the same readback as the open one again.
    await h.sees(h.latest);
    assert.equal(h.isOpen(), left === WAIT, `${name}, and then a new record`);
  });
});

test("a call that is over gets no offer and no clip any more", async (t) => {
  await Promise.all(
    ENDINGS.filter(isPermanent).map(async ([name, ends]) => {
      const h = await reoffering(t);
      assert.equal(await h.offers(), true, name);
      await ends(h);
      h.stops(name);
      assert.equal(await h.offers(), false, `${name}, then another offer`);
      h.stops(`${name}, and its answer`);
      assert.deepEqual(h.line.diagnostics().quoteRefusals.slice(-2), [
        "call_over",
        "other_offer_presented",
      ]);
      const before = await call(t, B05, FREE, {
        beforePlay: (h) => h.beforePlay?.(),
        run: careless(),
      });
      await before.asked();
      await ends(before);
      refuses(before, [[`${name}, before`, play(before, B05, FREE, 0)]]);
      assert.deepEqual((await before.left()).clips, []);
      assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]));
    }),
  );
});

test("each column of the API's record is known, and the others stop nothing", async (t) => {
  const row = cut(
    apiSource("voice-session.repository"),
    /^(?:export )?(?:type|interface) VoiceSessionRow [^]*?^\}/mu,
  );
  const columns = Array.from(
    row.matchAll(/^ {2}(\w+)\??:/gmu),
    ([, key]) => key,
  );
  assert.ok(columns.length > 20);
  assert.deepEqual(
    Object.keys({ ...COLUMNS, ...FREE_COLUMNS }).sort(),
    columns.sort(),
  );
  const h = await reoffering(t);
  assert.deepEqual(
    Object.keys(h.view("p").session)
      .map((key) => key.replace(/[A-Z]/gu, (letter) => `_${letter}`))
      .map((key) => key.toLowerCase())
      .sort(),
    columns,
  );
  /** Whether a readback is open after the API showed this meanwhile. */
  const isOpenWith = async (change) => {
    await h.prepares();
    await h.present(h.latest);
    await h.sees(h.latest, change);
    await h.assistant(h.readbackText());
    await h.arm(h.latest, ++h.generation, {}, null);
    return h.isOpen();
  };
  for (const [column, value] of Object.entries(FREE_COLUMNS))
    assert.equal(
      await isOpenWith({ [camelCase(column)]: value }),
      true,
      column,
    );
  // A column that is left out this time keeps the value it had.
  for (const column of columns)
    assert.equal(
      await isOpenWith({ [camelCase(column)]: undefined }),
      !NAMING_COLUMNS.includes(column),
      column,
    );
  // One that no record ever had is no proof.
  const open = {
    sessionId: SESSION,
    channelId: CHANNEL,
    offer: { resourceScopeId: "scope-1", routeProfileVersion: 1 },
    confirmation: { confirmationId: "confirmation-p", leaseEpoch: h.lease },
  };
  const shown = Object.fromEntries(
    Object.entries(h.view("p").session).map(([key, value]) => [
      key.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
      value,
    ]),
  );
  assert.deepEqual(sessionProblems(shown, open), []);
  for (const column of columns)
    assert.deepEqual(
      sessionProblems({ ...shown, [column]: undefined }, open).map(
        (problem) => problem.column,
      ),
      [
        ...(column in COLUMNS ? [column] : []),
        // This one is compared with the other.
        ...(column === "input_epoch" ? ["last_resolved_input_epoch"] : []),
      ],
      column,
    );
  // These are compared as numbers, so nothing else may stand for one.
  for (const column of [
    "session_version",
    "input_epoch",
    "last_applied_control_sequence",
  ])
    for (const value of [null, "1", -1])
      assert.ok(
        sessionProblems({ ...shown, [column]: value }, open).some(
          (problem) => problem.column === column,
        ),
        `${column} ${value}`,
      );
  await h.left();
});

/**
 * What may differ in the requests and replies that lead to an answer, because
 * it says nothing about the offer: the numbers that name one request, one task
 * or one playback, the text of a capability, and what COLUMNS leaves out. A
 * reply may have more than this. A column that is left out keeps its value.
 */
const freelyAsked = [
  "inputEpoch higher",
  "inputEpoch lower",
  "lastProcessedInputSequence higher",
  "lastProcessedInputSequence lower",
  "providerResponseId changed",
  "sessionVersion higher",
  "sessionVersion lower",
  "sourceUtteranceRefs.0 changed",
  "sourceUtteranceRefs.0 left out",
  "sourceUtteranceRefs.extra added",
].map((name) => `body trustedContext.${name}`);
const FREELY_EXCHANGED = {
  offer: [
    ...freelyAsked,
    "reply data.extra added",
    "reply data.operation_ref changed",
    "reply data.task_ref changed",
    "reply data.task_ref left out",
    "reply extra added",
  ],
  presentation: [
    ...freelyAsked,
    "reply data.extra added",
    // The timeline compares a version with the ones before it.
    "reply data.proposal_version higher",
    "reply data.proposal_version lower",
    "reply data.readback_playback_id changed",
    "reply extra added",
  ],
  record: [
    "reply extra added",
    "reply session.extra added",
    "reply session.lastAppliedControlSequence higher",
    "reply session.lastAppliedControlSequence lower",
    "reply session.sessionVersion higher",
    "reply session.sessionVersion lower",
    ...Object.entries(FREE_COLUMNS).flatMap(([column, value]) =>
      (typeof value === "number" ? ["higher", "lower"] : ["changed"]).map(
        (how) => `reply session.${camelCase(column)} ${how}`,
      ),
    ),
    ...Object.keys({ ...COLUMNS, ...FREE_COLUMNS })
      .filter((column) => !NAMING_COLUMNS.includes(column))
      .map((column) => `reply session.${camelCase(column)} left out`),
  ],
  capability: [
    "body extra added",
    "body leaseEpoch left out",
    "body leaseEpoch lower",
    // It is then the capability of another call.
    "body voiceSessionId changed",
    "body voiceSessionId left out",
    "reply extra added",
    "reply token changed",
    "reply token left out",
  ],
  completion: ["body extra added", "reply extra added"],
};
test("no field of a request or a reply of an offer can be changed unnoticed", async (t) => {
  const exchanges = [];
  const first = await reoffering(t);
  first.exchanged = (exchange) => {
    exchanges.push(exchange);
    return exchange;
  };
  assert.equal(await first.offers(), true);
  await first.left();
  const names = Object.keys(FREELY_EXCHANGED);
  assert.equal(exchanges.length, names.length);
  const cases = exchanges.flatMap((exchange, at) =>
    ["body", "reply"].flatMap((side) =>
      Array.from(tampered(exchange[side] ?? {}), ([name]) => [at, side, name]),
    ),
  );
  assert.ok(cases.length > 200, `${cases.length} changes`);
  const unnoticed = [];
  await onSomeCalls(t, cases, async (h, at, side, name) => {
    // Two versions that nobody sees. Any call may get any of the changes, so
    // one that lowers a version may be its first, or follow one that raised it.
    h.view(h.latest);
    h.view(h.latest);
    let seen = 0;
    h.exchanged = (exchange) => {
      if (seen++ !== at) return exchange;
      const changed = Object.fromEntries(tampered(exchange[side] ?? {}));
      assert.ok(name in changed, name);
      return { ...exchange, [side]: changed[name] };
    };
    // A number of a lease that was seen once is over for all later offers.
    if (await h.offers()) unnoticed.push(`${names[at]} ${side} ${name}`);
    h.exchanged = (exchange) => exchange;
    h.lease += 1;
    // A request with another ID leaves the one that the model made open.
    await lost(h);
  });
  assert.deepEqual(
    unnoticed.sort(),
    Object.entries(FREELY_EXCHANGED)
      .flatMap(([name, free]) => free.map((change) => `${name} ${change}`))
      .sort(),
  );
});

test("each error of a tool is known, and the others leave the offer open", () => {
  const contract = readFileSync(
    new URL(
      "../../../../packages/contracts/src/voice-agent-tools.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const codes = Array.from(
    cut(
      contract,
      /^export const voiceToolErrorCodeSchema[^]*?^\]\);$/mu,
    ).matchAll(/"(\w+)"/gu),
    ([, code]) => code,
  );
  assert.deepEqual(
    Object.keys(ERRORS).filter((code) => !code.startsWith("VOICE_")),
    codes,
  );
  for (const [code, left] of Object.entries(ERRORS))
    for (const envelope of [
      { data: { error_code: code } },
      { error: { code } },
    ]) {
      assert.equal(endedByReply(envelope), left === OFFER ? OFFER : undefined);
      assert.equal(isOutdated(envelope), left === WAIT, code);
    }
  assert.equal(isOutdated(undefined), false);
});

test("a record that comes late does not undo a newer one", async (t) => {
  const h = await reoffering(t);
  assert.equal(await h.offers(), true);
  const older = h.view(h.latest);
  await h.says(h.latest);
  await h.session("", undefined, older);
  h.stops("after an older record");
  // Asked for before the caller spoke, and answered after that.
  await h.offers();
  await h.sees(h.latest, {}, () => h.says(h.latest));
  h.stops("after a record that was asked for too early");
  // The caller said nothing here, so only the versions tell the two apart.
  await h.offers();
  const before = h.view(h.latest);
  await h.sees(h.latest, { mediaState: "reconnecting" });
  await h.session("", undefined, before);
  h.stops("after a record from before the line was lost");
  await h.sees(h.latest);
  assert.equal(h.isOpen(), true);
  await h.says(h.latest);
  await h.ignores(h.latest);
  h.line.send(play(h, B05, FREE, 1));
  await h.played(2);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});

test("only what the contract and the API know as harmless leaves an offer open", () => {
  // The contract lists the transfer tools together, also the one that asks.
  const harmless = ["get_handoff_status"];
  assert.equal(new Set(toolModes.map(([name]) => name)).size, 20);
  for (const [name, mode] of toolModes)
    assert.equal(
      endedByTool(name),
      name === "present_confirmation"
        ? READBACK
        : mode === "read" || harmless.includes(name)
          ? undefined
          : OFFER,
      name,
    );
  // The requests that change something in this session, from its controllers.
  const routes = new Set(
    ["voice-booking.controller", "voice-callback.controller"].flatMap((name) =>
      Array.from(
        apiSource(name).matchAll(/@Post\("sessions\/:sessionId\/([\w-]+)/gu),
        ([, route]) => route,
      ),
    ),
  );
  const left = (what) =>
    [...routes].filter((route) => endedByRoute(route, {}) === what).sort();
  assert.deepEqual(left(undefined), [
    "confirmations",
    "pbx-carrier-recovery",
    "pbx-handoff-recovery",
    "pbx-handoff-reservation",
    "pbx-recorded-disclosure",
    "pbx-recording-events",
    "recording-checkpoints",
    "recording-events",
  ]);
  assert.deepEqual(left(READBACK), ["dialogue-snapshot", "input-resolutions"]);
  assert.equal(endedByReply(), undefined);
  assert.equal(endedByReply({ data: null }), undefined);
});

test("a request that breaks the contract speaks for nobody", async () => {
  const contracts = new URL(
    "../../../../packages/contracts/src/",
    import.meta.url,
  ).href;
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      context.parentURL?.startsWith(contracts) && specifier.startsWith(".")
        ? next(`${specifier.replace(/\.js$/u, "")}.ts`, context)
        : next(specifier, context),
    load: (url, context, next) =>
      url.startsWith(contracts)
        ? {
            format: "module",
            shortCircuit: true,
            source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
              mode: "transform",
            }),
          }
        : next(url, context),
  });
  const {
    trustedExecutionContextSchema: contract,
    voiceToolExecutionRequestSchema: request,
  } = await import(`${contracts}voice-agent-tools.ts`);
  hooks.deregister();
  const context = {
    voiceSessionId: SESSION,
    resourceScopeId: "scope-1",
    routeProfileVersion: 1,
    principalGrantRef: "grant-1",
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 1,
    providerConnectionGeneration: 1,
    providerResponseId: "response-1",
    providerCallId: "wire-1",
    executionRef: "execution-1",
    sourceUtteranceRefs: ["utterance-1"],
    confirmationUtterance: {
      requestId: "00000000-0000-4000-8000-000000000000",
      providerResponseId: "response-1",
      providerItemId: "item-1",
      providerCallId: "wire-1",
      sourceUtteranceRef: "utterance-1",
      callerLegId: SESSION,
      confirmationId: "confirmation-1",
      startedAfterPlaybackSeq: 9,
      playbackGeneration: 1,
      echoFiltered: true,
    },
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
    confirmationEvidenceRef: "evidence-1",
  };
  assert.deepEqual(
    Object.keys(contract.shape).sort(),
    Object.keys(context).sort(),
  );
  const values = [
    ...[undefined, null, true, false, 0, 1, -1, 1.5, "", " ", "1", {}, []],
    ...["ai", "human", ` ${SESSION} `],
    ...[160, 161, 600, 601].map((length) => "x".repeat(length)),
    ...["", "utterance-1"].map((ref) => [ref]),
    ...[64, 65].map((length) => Array(length).fill("utterance-1")),
    "00000000-0000-0000-0000-000000000000",
    "ABCDEFAB-CDEF-4ABC-8DEF-ABCDEFABCDEF",
    "abcdefabcdef4abc8defabcdefabcdef",
    "abcdefab-cdef-4abc-8def-abcdefabcdeg",
  ];
  let taken = 0;
  let refused = 0;
  const compare = (changed) => {
    const isValid = contract.safeParse(changed).success;
    const what = inspect(changed, { breakLength: Infinity });
    if (isValid) taken += 1;
    else refused += 1;
    assert.equal(
      authorityOf(changed) !== undefined,
      isValid && changed.controlOwner === "ai",
      what,
    );
    if (!isValid) assert.equal(answerOf(changed), undefined, what);
  };
  const { confirmationUtterance: heard, ...rest } = context;
  assert.notEqual(answerOf(context), undefined);
  assert.equal(answerOf(rest), undefined);
  for (const [record, put] of [
    [context, (changed) => changed],
    [heard, (confirmationUtterance) => ({ ...rest, confirmationUtterance })],
  ]) {
    compare(put({ ...record, extra: undefined }));
    compare(put({ ...record, extra: 1 }));
    for (const key of Object.keys(record)) {
      compare(put({ ...record, [key]: undefined }));
      compare(
        put(
          Object.fromEntries(
            Object.entries(record).filter(([other]) => other !== key),
          ),
        ),
      );
      for (const value of values) compare(put({ ...record, [key]: value }));
    }
  }
  assert.ok(taken > 50 && refused > 400, `${taken} and ${refused}`);
  assert.equal(authorityOf(undefined), undefined);
  assert.equal(answerOf(undefined), undefined);

  // The whole request, for the tools that lead to a cancellation.
  const asked = (name, args) => ({
    toolCall: { name, args },
    trustedContext: context,
    deadlineMs: 1000,
  });
  const agrees = (body) =>
    assert.equal(
      isOfferRequest(body),
      request.safeParse(body).success,
      inspect(body, { depth: 4, breakLength: Infinity }),
    );
  for (const whole of [
    asked("prepare_booking_cancellation", {
      booking_ref: ORDER,
      task_ref: "task-1",
      reason: "行程改了",
    }),
    asked("present_confirmation", { proposal_ref: "p1" }),
    ...["confirm", "reject", "correct", "unclear"].map((decision) =>
      asked("respond_to_confirmation", { proposal_ref: "p1", decision }),
    ),
  ]) {
    assert.equal(isOfferRequest(whole), true);
    for (const [, body] of tampered(whole)) agrees(body);
    for (const [key, value] of Object.entries(whole.toolCall.args))
      for (const other of [...values, value]) {
        const args = { ...whole.toolCall.args, [key]: other };
        agrees({ ...whole, toolCall: { ...whole.toolCall, args } });
      }
    for (const deadlineMs of [...values, 30_000, 30_001])
      agrees({ ...whole, deadlineMs });
  }
  // The other tools are none of these, whatever the contract says.
  assert.equal(isOfferRequest(asked("list_bookings", {})), false);
  assert.equal(isOfferRequest(undefined), false);
});

test("an executor that cannot say whether it still runs gets no clip out", async (t) => {
  const h = await call(t, B05, FREE, {
    beforePlay: (h) => h.beforePlay?.(),
    run: careless({ running: undefined }),
  });
  await h.asked();
  refuses(h, [["the question", play(h, B05, FREE, 0)]]);
  assert.deepEqual((await h.left()).clips, []);
});

test("the answer does not cut into what the assistant says next", async (t) => {
  const h = await call(t, B05, FREE, {
    beforePlay: (h) => h.beforePlay?.(),
    run: careless(),
  });
  await answerable(h);
  const said = h.assistant(Buffer.concat(Array(9).fill(pcmOf("請問？"))));
  await h.until(() => h.count("speech_started") === 3);
  refuses(h, [["while it speaks", play(h, B05, FREE, 1)]]);
  await said;
  refuses(h, [["after it spoke", play(h, B05, FREE, 1)]]);
  assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]));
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
  const elsewhere = ({ transcoded: { location } }) => ({
    transcoded: { location },
  });
  for (const [assets, left] of [
    [altered(question, elsewhere(answer)), []],
    [altered(answer, elsewhere(question)), locations(question)],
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

test("a recording that the caller process does not have stops the run", async (t) => {
  const [question] = SPOKEN[FREE];
  const h = await call(t, B05, FREE, {
    planned: playbackAssets,
    assets: altered(question, { transcoded: { sha256: "0".repeat(64) } }),
  });
  await h.asked();
  await assert.rejects(h.done, /not in the validated corpus/u);
  assert.deepEqual((await h.left()).clips, []);
});

// ---- What the finished call shows -------------------------------------------

/** The reasons for a whole recorded call, judged as the formal path does. */
const judged = async (h) => {
  const scenarioRun = await h.done;
  assert.equal(scenarioRun.reason, "steps_complete");
  return verifyScenarioRun({
    caseId: B05,
    callIdHash: h.line.callIdHash,
    events: h.line.recording(),
    scenarioRun,
  }).reasons;
};

test("a decision without the spoken answer fails, even with its receipt", async (t) => {
  const h = await call(t, B05, FREE, {
    beforePlay(h, { utterance_id }) {
      if (utterance_id === SPOKEN[FREE][1].utterance_id) h.hold();
    },
  });
  await offered(h);
  await h.arm("p1");
  // The command is out, but the line has not carried one sample of it.
  await h.decide("p1", "confirm");
  const early = ["scenario_change_without_answer", "scenario_offer_withdrawn"];
  assert.deepEqual(await judged(h), ["scenario_clip_not_played", ...early]);
  // Saying it afterwards does not make the decision the caller's.
  h.release();
  await h.played(2);
  assert.deepEqual(await judged(h), early);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});

const UNDONE = "scenario_cancellation_not_observed";
const WITHDRAWN = "scenario_offer_withdrawn";
const TOO_EARLY = "scenario_change_without_answer";
const OTHER = "scenario_change_of_another_offer";
const AGAIN = "scenario_repeated_change";
const RESULT = "scenario_result_mismatch";
/** The stored receipt that the API sends for a decision it already has. */
const REPLAY = {
  fee_minor: undefined,
  fee_known: undefined,
  idempotent_replay: true,
};
test("a repeated request that the API answers from its receipt changes nothing", async (t) => {
  const h = await call(t, B05, FREE);
  await offered(h);
  await h.arm("p1");
  await h.played(2);
  await h.decide("p1", "confirm");
  await h.decide("p1", "confirm", REPLAY);
  assert.deepEqual(await judged(h), []);
  // It still has to be the receipt of this cancellation.
  await h.decide("p1", "confirm", { ...REPLAY, booking_ref: "another-order" });
  assert.deepEqual(await judged(h), [RESULT]);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});
for (const [name, decide, reasons] of [
  ["nothing was decided", () => {}, ["missing_expected_tool", UNDONE]],
  [
    "another offer was confirmed",
    (h) => h.decide("p0", "confirm"),
    [WITHDRAWN, OTHER, RESULT, UNDONE],
  ],
  [
    "both offers were confirmed",
    async (h) => {
      await h.decide("p1", "confirm");
      await h.decide("p0", "confirm");
    },
    [OTHER, AGAIN, RESULT],
  ],
  [
    "the offer was confirmed twice",
    async (h) => {
      await h.decide("p1", "confirm");
      await h.decide("p1", "confirm");
    },
    [AGAIN],
  ],
  [
    "two operations have a receipt for the one offer",
    async (h) => {
      await h.decide("p1", "confirm");
      await h.decide("p1", "confirm", { operation_ref: "operation-p0" });
    },
    [OTHER, AGAIN, RESULT],
  ],
  [
    "only the stored receipt of an earlier decision was sent",
    (h) => h.decide("p1", "confirm", REPLAY),
    [UNDONE],
  ],
  [
    "the API carried out another operation",
    async (h) => {
      await h.decide("p1", "confirm", { operation_ref: "operation-p0" });
      // Naming the offer in the request does not make it the one carried out.
      const decided = h.line
        .recording()
        .find(({ type }) => type === "confirmation_decided");
      assert.equal(decided.playbackIdHash, undefined);
    },
    [OTHER, RESULT, UNDONE],
  ],
  ...Object.entries({
    "cancelled another order": { booking_ref: "another-order" },
    "does not say which order": { booking_ref: undefined },
    "charged another fee": { fee_minor: 100 },
    "does not know the fee": { fee_minor: null, fee_known: false },
    "names no fee": { fee_minor: undefined, fee_known: undefined },
    "did something else": { effect: "create_booking" },
    "did not cancel the order": { status: "active" },
  }).map(([what, reply]) => [
    `the API ${what}`,
    (h) => h.decide("p1", "confirm", reply),
    [RESULT, UNDONE],
  ]),
  [
    "the reply is about another tool",
    (h) => h.decide("p1", "confirm", {}, { tool: "get_booking" }),
    ["disallowed_tool_failure", UNDONE],
  ],
  [
    "the reply is about another request",
    (h) =>
      h.decide("p1", "confirm", {}, { correlation_ref: "execution-other" }),
    ["disallowed_tool_failure", UNDONE],
  ],
  [
    "another provider connection asked for the decision",
    (h) => {
      const wire = { connection_sha256: "connection-2" };
      return h.decide("p1", "confirm", {}, { wire });
    },
    [OTHER, UNDONE],
  ],
  // What the API would not take as this caller's answer to this readback.
  [
    "the decision comes with more than the contract knows",
    (h) => h.decide("p1", "confirm", {}, { args: { booking_ref: ORDER } }),
    [OTHER, UNDONE],
  ],
  [
    "the answer is about another readback",
    async (h) => {
      const context = h.heard("p1", { confirmationId: "confirmation-p0" });
      await h.decide("p1", "confirm", {}, { context });
      // The recording does not call it a decision on the one that was heard.
      const decided = h.line
        .recording()
        .find(({ type }) => type === "confirmation_decided");
      assert.equal(decided.playbackIdHash, undefined);
    },
    [OTHER, UNDONE],
  ],
  ...[
    [{ confirmationId: undefined }],
    [{ callerLegId: "voice-session-2" }],
    [{ providerCallId: "wire-1" }],
    [{ providerResponseId: "response-wire-1" }],
    [{ sourceUtteranceRef: "utterance-wire-1" }],
    [{ startedAfterPlaybackSeq: PLAYED_UP_TO - 1 }],
    [{ playbackGeneration: 2 }],
    [{ echoFiltered: false }],
    [{}, { confirmationUtterance: undefined }],
    [{}, { sourceUtteranceRefs: [] }],
    [{}, { providerResponseId: undefined }],
    // Another session, scope, route, lease or provider connection asks.
    [{ callerLegId: "voice-session-2" }, { voiceSessionId: "voice-session-2" }],
    [{}, { voiceSessionId: "voice-session-2" }],
    [{}, { resourceScopeId: "scope-2" }],
    [{}, { routeProfileVersion: 2 }],
    [{}, { controlOwner: "human" }],
    [{}, { leaseEpoch: 2 }],
    [{}, { providerConnectionGeneration: 2 }],
  ].map(([heard, context = {}]) => [
    `the answer is passed on with ${inspect({ ...heard, ...context })}`,
    (h) =>
      h.decide(
        "p1",
        "confirm",
        {},
        { context: (id) => ({ ...h.heard("p1", heard)(id), ...context }) },
      ),
    [
      ...(context.voiceSessionId ? ["disallowed_tool_failure"] : []),
      OTHER,
      UNDONE,
    ],
  ]),
  [
    "the offer was turned down",
    (h) => h.decide("p1", "reject"),
    [WITHDRAWN, UNDONE],
  ],
  [
    "the cancellation is still under way",
    (h) => h.decide("p1", "confirm", { receipt_status: "pending" }),
    [UNDONE],
  ],
])
  test(`the check after the call fails when ${name}`, async (t) => {
    const h = await call(t, B05, FREE);
    await offered(h);
    await h.arm("p1");
    await h.played(2);
    await decide(h);
    assert.deepEqual(await judged(h), reasons);
    assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
  });

/** B05 A, from the greeting until the caller has said the whole answer. */
async function answered(t, options) {
  const h = await call(t, B05, FREE, options);
  await h.asked();
  await h.played(1);
  await h.present("early");
  await h.prepare("p1");
  await h.present("p1");
  await h.assistant(h.readbackText());
  await h.arm("p1");
  h.generation = 1;
  await h.played(2);
  return h;
}
/** Runs these a few at a time. Each of them needs a whole call. */
async function eachOf(cases, check) {
  const left = [...cases];
  const next = async () => {
    while (left.length) await check(...left.shift());
  };
  await Promise.all(Array.from({ length: 10 }, next));
}
// The API takes a decision also while these are not settled. They only matter
// for what the caller hears.
const ONLY_BEFORE = new Set([
  'a session whose media_state is "reconnecting"',
  'a session whose media_state is "a new state"',
  'a session whose commit_status is "pending"',
  'a session whose commit_status is "a new state"',
  "a session whose last_resolved_input_epoch is 0",
  // Gemini passes the answer on through one more connection of its own.
  "a provider session that came back",
]);
/**
 * One function judges the replies, before the answer and after it. The test
 * before the answer goes through all of them. Here each needs a whole call, so
 * one for each column, and one refusal of a kind, stands for the others.
 */
const KINDS =
  /^(a session whose \w+|the error|a capability that is refused|a \w+ that the API turns away) /u;
function oneOfEachKind(cases) {
  const seen = new Set();
  return cases.filter(([name, , left]) => {
    const kind = name.match(KINDS)?.[1] ?? name;
    if (seen.has(`${kind}, ${left}`)) return ONLY_BEFORE.has(name);
    return seen.add(`${kind}, ${left}`);
  });
}
test("what ended the offer after the answer, and before the decision, fails the run", async (t) => {
  const cases = oneOfEachKind(ENDINGS);
  assert.ok(cases.length > 90);
  await eachOf(cases, async (name, ends) => {
    const h = await answered(t);
    await ends(h);
    // The Worker reads the session once more before it asks for the decision.
    await h.decide("p1", "confirm");
    const reasons = await judged(h);
    assert.equal(reasons.includes(WITHDRAWN), !ONLY_BEFORE.has(name), name);
    if (ONLY_BEFORE.has(name)) assert.deepEqual(reasons, [], name);
    assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]), name);
  });
});
test("a caller who hung up is asked nothing, and decides nothing any more", async (t) => {
  // The API is told of neither, so only the caller's own end of the line tells.
  const ways = {
    "the caller hangs up": async (h) => {
      h.ua.hangup();
      await h.until(() => h.count("ended") === 1);
    },
    "the caller process ends": async (h) => {
      h.crash();
      await h.until(() => h.count("closed") === 1);
      assert.equal(h.count("ended"), 0);
    },
  };
  for (const [name, ends] of Object.entries(ways)) {
    const before = await call(t, B05, FREE, {
      beforePlay: (h) => h.beforePlay?.(),
      run: careless(),
    });
    await before.asked();
    await ends(before);
    refuses(before, [[name, play(before, B05, FREE, 0)]]);
    assert.deepEqual((await before.left()).clips, [], name);
    const h = await answered(t);
    await ends(h);
    await h.decide("p1", "confirm");
    assert.ok((await judged(h)).includes(WITHDRAWN), name);
    await h.left();
  }
});
test("a decision uses the offer up, so nothing after it ends the offer", async (t) => {
  const h = await answered(t);
  await h.decide("p1", "confirm");
  assert.deepEqual(await judged(h), []);
  for (const [name, ends] of ENDINGS) {
    await ends(h);
    assert.equal((await judged(h)).includes(WITHDRAWN), false, name);
  }
  await h.left();
});
test("a reply that comes after the decision can still show that it came too late", async (t) => {
  const order = { booking_ref: ORDER, status: "cancelled" };
  const consumed = {
    confirmationState: "consumed",
    activeConfirmationId: null,
    dialogState: "closed",
  };
  const operation = { operation_ref: "operation-p1", status: "succeeded" };
  await eachOf(
    [
      ["no confirmation", shows({ activeConfirmationId: null }), true],
      ["an invalidated one", shows({ confirmationState: "invalidated" }), true],
      ["a person", shows({ controlOwner: "human" }), true],
      ["another owner", tool("get_booking", {}, OWNED), true],
      [
        "an order out of reach",
        hidden("get_booking", { booking_ref: ORDER }, { outcome: "rejected" }),
        true,
      ],
      // This is what the decision itself does.
      ["a used confirmation", shows(consumed), false],
      ["an open readback", shows({}), false],
      ["a cancelled order", tool("get_booking", order), false],
      ["a finished operation", tool("get_operation_status", operation), false],
    ],
    async (name, asks, isLate) => {
      const h = await answered(t);
      await asks(h, () => h.decide("p1", "confirm"));
      assert.equal((await judged(h)).includes(WITHDRAWN), isLate, name);
      await h.left();
    },
  );
});
test("a decision that is asked for while something else ends the offer is too late", async (t) => {
  // Neither of the replies says so, and the API works on them in any order.
  const ways = {
    "a takeover": session("handoffs/handoff-1/pbx-takeover", {}),
    "a new lease": (h, meanwhile) => h.admit({ epoch: 1 }, meanwhile),
    "a transfer": tool("request_handoff", TRANSFER),
  };
  await eachOf(Object.entries(ways), async (name, asks) => {
    const h = await answered(t);
    await asks(h, () => h.decide("p1", "confirm"));
    assert.ok((await judged(h)).includes(WITHDRAWN), name);
    await h.left();
  });
});
test("an answer is passed on again after it was not understood, or after a noise", async (t) => {
  const h = await answered(t);
  await h.decide("p1", "unclear");
  await h.says("p1");
  await h.ignores("p1");
  await h.connect("connection-2");
  await h.connect("connection-2", "provider_disconnected");
  await h.decide("p1", "confirm");
  assert.deepEqual(await judged(h), []);
  assert.deepEqual(h.line.diagnostics().quoteRefusals, [
    "other_offer_presented",
  ]);
  await h.left();
  // The same decision with an earlier input is one that the API turns down.
  const late = await answered(t);
  await late.says("p1");
  await late.ignores("p1");
  late.epoch -= 1;
  await late.decide("p1", "confirm");
  assert.deepEqual(await judged(late), [WITHDRAWN]);
  await late.left();
  // So is one that is asked for while the API is still told of new words.
  const during = await answered(t);
  await during.says("p1", {
    meanwhile: () => {
      during.epoch -= 1;
      return during.decide("p1", "confirm");
    },
  });
  assert.deepEqual(await judged(during), [WITHDRAWN]);
  await during.left();
});

// ---- When the model asked --------------------------------------------------

// The Worker passes a request on some time after the model made it. What counts
// is what the model had heard by then, not what was said until the request came.
const PREPARE = "prepare_booking_cancellation";
const PRESENT = "present_confirmation";
const DECIDE = "respond_to_confirmation";
/** The line carries nothing of this clip before the test lets it go on. */
const heldAt = (scenario, position, options) => ({
  ...options,
  beforePlay(h, { utterance_id }) {
    if (utterance_id === SPOKEN[scenario][position].utterance_id) h.hold();
  },
});
/** Both calls with a quoted fee, each in every one of these ways. */
const inBothCalls = (ways) =>
  [FREE, LATE].flatMap((scenario) =>
    Object.entries(ways).map(([name, way]) => [
      `${scenario}: ${name}`,
      scenario,
      way,
    ]),
  );
/** From the offer until the API has completed its readback. */
const readsBackTo = async (h, ref = "p1") => {
  await h.present(ref);
  await h.assistant(h.readbackText());
  await h.arm(ref);
};

test("an offer that the model asked for before the whole question is none", async (t) => {
  const turn = { provider_turn_sha256: "turn-1" };
  const ways = {
    "the request came after the question": {},
    "the provider repeated the call after the question": {
      after: (h, id) => h.model(PREPARE, id),
    },
    "the model had begun to write the call": {
      before: (h, id) =>
        h.begins("argument_delta", { call_id_sha256: sha256(id) }),
      asked: "slow",
      after: (h, id) => h.model(PREPARE, id),
    },
    "the response with the call had begun": {
      before: (h) => h.begins("response_created", turn),
      asked: "slow",
      after: (h, id) => h.model(PREPARE, id, turn),
    },
    "the Worker had asked for the response with the call": {
      before: (h) => h.begins("response_create"),
      asked: "slow",
      after: (h, id) => h.model(PREPARE, id),
    },
  };
  await eachOf(inBothCalls(ways), async (name, scenario, way) => {
    const h = await call(t, B05, scenario, heldAt(scenario, 0));
    await h.asked();
    way.before?.(h, way.asked);
    await h.prepare(
      "p1",
      {},
      {
        asked: way.asked,
        async between(id) {
          assert.equal(h.count("played"), 0, name);
          h.release();
          await h.played(1);
          way.after?.(h, id);
        },
      },
    );
    await readsBackTo(h);
    await h.ua.spoken();
    await h.decide("p1", "confirm");
    const { clips } = await h.left();
    assert.deepEqual(clips, locations(SPOKEN[scenario][0]), name);
    assert.deepEqual(
      h.line.diagnostics().quoteRefusals,
      ["question_not_played", "other_offer_presented"],
      name,
    );
    assert.equal((await h.done).reason, "call_ended", name);
  });
});

const TURN = { provider_turn_sha256: "turn-1" };
const CALL_ID = { call_id_sha256: sha256("wire-1") };
/** Why the offer counts for nothing when `begins` came before `played`. */
async function refusedInOneMillisecond({ begins, played, then }) {
  let ms = 0;
  const [question] = SPOKEN[FREE];
  const reports = [];
  const line = createCallSource({
    caseId: B05,
    scenario: FREE,
    playbackIndex: realIndex,
    callId: CALL,
    hashId,
    clock: { now: () => ms, at: () => () => {} },
    ua: { dial() {}, play() {}, hangup() {}, report: (n) => reports[n] },
    selectTurn: () => ({ turnId: question.turn_id }),
    cancellation: { bookingRef: ORDER, hearsReadback: () => true },
  });
  line.source.subscribe({
    event: () => true,
    playback() {},
    end() {},
    error() {},
    running: () => true,
  });
  const post = (path, body, reply) =>
    line.observeFetch(async () => formalReply(reply))(`${LINE}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  const seen = (event_type, fields) =>
    line.observeProvider({
      event_type,
      provider: "openai",
      connection_sha256: "connection-1",
      ...fields,
    });
  const reported = (frame) => {
    reports.push(structuredClone(frame));
    line.observeUa(frame);
  };
  const channel = { id: CHANNEL, protocol_id: CALL };
  line.observeAri(JSON.stringify({ type: "StasisStart", channel }));
  await post(
    "pbx/admissions",
    { providerCallId: CHANNEL },
    { sessionId: SESSION },
  );
  seen("provider_connected");
  reported({ type: "speech_started", id: 1, atMs: ms });
  const { location, sha256: digest } = question.original;
  const audio = { path: new URL(location, assetRoot).pathname, sha256: digest };
  reported({ type: "speech_ended", id: 1, atMs: ms, audio });
  await new Promise(setImmediate);
  const { playbackIdHash, playbackGeneration } = line.source.currentPlayback(
    line.callIdHash,
  );
  line.send({
    type: "play",
    case_id: B05,
    atMs: ms,
    callIdHash: line.callIdHash,
    sessionIdHash: `session#${SESSION}`,
    playbackIdHash,
    playbackGeneration,
    media: compileCase(B05, realIndex, { scenario: FREE }).media_plan[0],
  });
  ms = 7;
  if (begins) seen(...begins);
  reported({
    type: "played",
    sha256: played ?? question.transcoded.sha256,
    startedAtMs: 1,
    atMs: ms,
  });
  if (then) seen(...then);
  seen("arguments_complete", { ...TURN, ...CALL_ID, tool_name: PREPARE });
  await post(
    `sessions/${SESSION}/tool-executions`,
    {
      toolCall: { name: PREPARE, args: { booking_ref: ORDER } },
      trustedContext: {
        voiceSessionId: SESSION,
        resourceScopeId: "scope-1",
        routeProfileVersion: 1,
        controlOwner: "ai",
        leaseEpoch: 1,
        sessionVersion: 1,
        providerConnectionGeneration: 1,
        providerResponseId: "response-1",
        providerCallId: "wire-1",
        executionRef: "execution-1",
        sourceUtteranceRefs: ["utterance-1"],
        inputEpoch: 1,
        lastProcessedInputSequence: 1,
      },
    },
    {
      tool: PREPARE,
      outcome: "ok",
      correlation_ref: "execution-1",
      data: {
        operation_ref: "operation-p1",
        proposal_ref: "p1",
        effect: "cancel_booking",
        booking_ref: ORDER,
        fee_minor: 0,
        fee_known: true,
        currency: "TWD",
        policy_note: termsOf(0),
        authoritative_readback: readbackOf(termsOf(0)),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    },
  );
  assert.equal(line.diagnostics().failure, null);
  return line.diagnostics().quoteRefusals;
}

test("the order counts, also when everything happens in one millisecond", async () => {
  const early = ["question_not_played"];
  for (const [seen, refusals] of [
    [{}, []],
    // The model begins to write the call, and ends after the question.
    [{ begins: ["argument_delta", CALL_ID] }, early],
    [{ begins: ["response_created", TURN] }, early],
    // It has not begun, but it does not hear more than the Worker waited for.
    [{ begins: ["response_create"] }, early],
    [{ begins: ["response_create"], then: ["response_create"] }, early],
    [{ then: ["response_create"] }, []],
    // The UA played something, but not the question.
    [{ played: "another-clip" }, early],
  ])
    assert.deepEqual(await refusedInOneMillisecond(seen), refusals);
});

test("no answer is played once the model has decided without it", async (t) => {
  // The model decides before the step with this number, and the Worker passes
  // it on at the very end, or never.
  const ways = Object.fromEntries(
    [0, 1, 2, 3, 4].flatMap((step) =>
      [true, false].map((passedOn) => [
        `before step ${step}, ${passedOn ? "passed on later" : "not passed on"}`,
        { step, passedOn },
      ]),
    ),
  );
  await eachOf(inBothCalls(ways), async (name, scenario, way) => {
    const h = await call(t, B05, scenario, { slowCheck: true });
    await h.asked();
    await h.played(1);
    const steps = [
      () => h.prepare("p1"),
      () => h.present("p1"),
      () => h.assistant(h.readbackText()),
      () => h.arm("p1"),
      () => h.judged.resolve(true),
    ];
    for (const [at, step] of steps.entries()) {
      if (at === way.step) h.model(DECIDE, "early");
      await step();
    }
    await h.settle();
    await h.ua.spoken();
    assert.equal(h.count("played"), 1, name);
    // Reporting the same call again makes it no later.
    h.model(DECIDE, "early");
    if (way.passedOn) await h.decide("p1", "confirm", {}, { asked: "early" });
    const { clips } = await h.left();
    assert.deepEqual(clips, locations(SPOKEN[scenario][0]), name);
    const { reason, commands } = await h.done;
    assert.equal(commands.length, 1, name);
    assert.notEqual(reason, "steps_complete", name);
  });
});

test("a decision made while the answer was still on its way fails the run", async (t) => {
  const child = { connection_sha256: "connection-2" };
  const gemini = "gemini_vertex";
  const ways = {
    "the request came after the answer": {
      reasons: [TOO_EARLY, WITHDRAWN],
    },
    "the provider repeated the call after the answer": {
      after: (h, id) => h.model(DECIDE, id),
      reasons: [TOO_EARLY, WITHDRAWN],
    },
    "the response with the decision had begun": {
      before: (h) =>
        h.begins("response_created", { provider_turn_sha256: "turn-1" }),
      asked: "slow",
      after: (h, id) => h.model(DECIDE, id, { provider_turn_sha256: "turn-1" }),
      reasons: [TOO_EARLY, WITHDRAWN],
    },
    "the Worker had asked for the response with the decision": {
      before: (h) => h.begins("response_create"),
      asked: "slow",
      after: (h, id) => h.model(DECIDE, id),
      reasons: [TOO_EARLY, WITHDRAWN],
    },
    // Another call of the model decided, and only a later one was passed on.
    "the model decided again after the answer": {
      before: (h) => h.model(DECIDE, "early"),
      asked: "again",
      after: (h, id) => h.model(DECIDE, id),
      reasons: [WITHDRAWN],
    },
    // Gemini judges the answer elsewhere. The request has an ID of its own.
    "Gemini opened the connection that judges the answer": {
      provider: gemini,
      before: (h) => h.connect("connection-2"),
      wire: null,
      reasons: [WITHDRAWN],
    },
    "Gemini decided on that connection": {
      provider: gemini,
      before: (h) => h.model(DECIDE, "child", child),
      wire: null,
      reasons: [WITHDRAWN],
    },
  };
  await eachOf(inBothCalls(ways), async (name, scenario, way) => {
    const { provider } = way;
    const h = await call(t, B05, scenario, heldAt(scenario, 1, { provider }));
    await h.asked();
    await h.played(1);
    await h.prepare("p1");
    await readsBackTo(h);
    // The command is out. The line has not carried one sample of it.
    assert.equal((await h.done).commands.length, 2, name);
    await way.before?.(h);
    await h.decide(
      "p1",
      "confirm",
      {},
      {
        wire: way.wire,
        asked: way.asked,
        async between(id) {
          assert.equal(h.count("played"), 1, name);
          h.release();
          await h.played(2);
          way.after?.(h, id);
        },
      },
    );
    assert.deepEqual(await judged(h), way.reasons, name);
    const { clips } = await h.left();
    assert.deepEqual(clips, locations(...SPOKEN[scenario]), name);
  });
});

test("what the model asked for ends an offer before the answer, and not after it", async (t) => {
  // The Worker turns it down, so the API never hears of it.
  const ways = Object.fromEntries(
    ["request_handoff", PREPARE, "get_booking"].map((name) => [name, name]),
  );
  await eachOf(inBothCalls(ways), async (name, scenario, tool) => {
    const before = await call(t, B05, scenario);
    await offered(before);
    before.model(tool, "other");
    await before.turnsDown("other");
    await before.arm("p1");
    await before.ua.spoken();
    const isRead = tool === "get_booking";
    if (isRead) await before.played(2);
    const { clips } = await before.left();
    const [question, answer] = SPOKEN[scenario];
    assert.deepEqual(
      clips,
      locations(question, ...(isRead ? [answer] : [])),
      name,
    );

    const h = await call(t, B05, scenario, heldAt(scenario, 1));
    await h.asked();
    await h.played(1);
    await h.prepare("p1");
    await readsBackTo(h);
    h.model(tool, "other");
    await h.turnsDown("other");
    h.release();
    await h.played(2);
    await h.decide("p1", "confirm");
    assert.deepEqual(await judged(h), [], `${name}, after the answer`);
    await h.left();
  });
});

test("a model that asked too early may ask again, and what it repeats counts once", async (t) => {
  const ways = {
    "the offer": async (h) => {
      h.model(PREPARE, "early");
      await h.played(1);
      await h.prepare("p0", {}, { asked: "early" });
      await h.prepare("p1");
      await readsBackTo(h);
    },
    "the offer, after a response that the Worker asked for": async (h) => {
      h.begins("response_create");
      h.begins("response_created", { provider_turn_sha256: "turn-0" });
      h.begins("response_done", { provider_turn_sha256: "turn-0" });
      await h.played(1);
      await h.prepare("p1");
      await readsBackTo(h);
    },
    "on a new connection, which uses the same ID": async (h) => {
      h.model(PREPARE, "early", { connection_sha256: "connection-9" });
      await h.connect("connection-9", "provider_disconnected");
      await h.played(1);
      h.model(PREPARE, "early");
      await h.prepare("p1", {}, { asked: "early" });
      await readsBackTo(h);
    },
    "the decision, which the Worker turned down": async (h) => {
      await h.played(1);
      await h.prepare("p0");
      await h.present("p0");
      h.model(DECIDE, "first");
      await h.turnsDown("first");
      await h.assistant(h.readbackText());
      await h.prepare("p1");
      await readsBackTo(h);
    },
    "the decision, which the API did not take": async (h) => {
      await h.played(1);
      await h.prepare("p0");
      await h.present("p0");
      await h.assistant(h.readbackText());
      await h.decide("p0", "unclear");
      await h.prepare("p1");
      await readsBackTo(h);
    },
    "nothing, but the provider repeats each call": async (h) => {
      await h.played(1);
      await h.prepare("p1", {}, { between: (id) => h.model(PREPARE, id) });
      await h.present("p1", {}, { between: (id) => h.model(PRESENT, id) });
      await h.assistant(h.readbackText());
      await h.arm("p1");
    },
  };
  await eachOf(inBothCalls(ways), async (name, scenario, walk) => {
    const h = await call(t, B05, scenario, { slowCheck: true });
    await h.asked();
    await walk(h);
    h.judged.resolve(true);
    await h.played(2);
    await h.decide(
      "p1",
      "confirm",
      {},
      { between: (id) => h.model(DECIDE, id) },
    );
    assert.deepEqual(await judged(h), [], name);
    const { clips } = await h.left();
    assert.deepEqual(clips, locations(...SPOKEN[scenario]), name);
  });
});

test("the answer waits for what the model asked, until the Worker dealt with it", async (t) => {
  const other = { connection_sha256: "connection-9" };
  const ways = {
    "the Worker turns it down": [{}, (h) => h.turnsDown("open")],
    "its connection ends": [
      other,
      (h) => h.connect("connection-9", "provider_disconnected"),
    ],
  };
  await eachOf(inBothCalls(ways), async (name, scenario, [wire, ends]) => {
    const h = await call(t, B05, scenario);
    await h.asked();
    await h.played(1);
    h.model("request_handoff", "open", wire);
    h.model("request_handoff", "another");
    // Asking what the API only reads keeps nobody waiting.
    h.model("get_booking", "read", wire);
    await h.prepare("p1");
    await readsBackTo(h);
    await ends(h);
    await h.settle();
    await h.ua.spoken();
    // The model still waits for what comes of the other one.
    assert.equal(h.count("played"), 1, name);
    await h.turnsDown("another");
    await h.played(2);
    await h.decide("p1", "confirm");
    assert.deepEqual(await judged(h), [], name);
    await h.left();
  });
});

// The provider names the tool last. Until then nobody knows what the model is
// about to ask for, so the answer has to wait for the end of its response.
const inTurn = (turn) => ({ provider_turn_sha256: turn });
const callIn = (id, turn = "turn-x") => ({
  ...(turn && inTurn(turn)),
  call_id_sha256: sha256(id),
});
const asksIn = (name, id, turn) => [
  "arguments_complete",
  { ...callIn(id, turn), tool_name: name },
];
const X_BEGINS = ["response_created", inTurn("turn-x")];
const X_ENDS = ["response_done", inTurn("turn-x")];
const ANOTHER_LINE = { connection_sha256: "connection-9" };
/** The response of the first request of each call. It ended long ago. */
const ENDED = "turn-of-wire-1";
/** After each of these the answer still waits. After `ends` it goes out. */
const UNFINISHED = {
  "it only speaks": { steps: [X_BEGINS], ends: X_ENDS },
  "the Worker asked for it": {
    steps: [
      ["response_create"],
      ["response_create"],
      ["response_created", inTurn(ENDED)],
      X_BEGINS,
    ],
    ends: X_ENDS,
  },
  "the start of the call was not seen": {
    steps: [["argument_delta", callIn("x")], asksIn("get_booking", "x")],
    ends: X_ENDS,
  },
  "it reads": {
    steps: [
      X_BEGINS,
      ["argument_delta", callIn("x")],
      asksIn("get_booking", "x"),
      ["argument_delta", callIn("x")],
    ],
    ends: X_ENDS,
  },
  "it reads twice": {
    steps: [
      X_BEGINS,
      ["argument_delta", callIn("x")],
      asksIn("get_booking", "x"),
      ["tool_result_sent", callIn("x")],
      ["argument_delta", callIn("y")],
      asksIn("list_bookings", "y"),
      ["tool_result_sent", callIn("y")],
    ],
    ends: X_ENDS,
  },
  "it is cut off while it writes a call": {
    steps: [X_BEGINS, ["argument_delta", callIn("x")]],
    ends: X_ENDS,
  },
  "it asks for a tool that does not exist": {
    steps: [
      X_BEGINS,
      ["argument_delta", callIn("x")],
      ["tool_result_sent", callIn("x")],
    ],
    ends: X_ENDS,
  },
  "another one ends": {
    steps: [
      X_BEGINS,
      ["response_created", inTurn("turn-y")],
      ["response_done", inTurn("turn-y")],
    ],
    ends: X_ENDS,
  },
  "its call names no response": {
    steps: [
      ["argument_delta", callIn("x", null)],
      ["response_done", {}],
    ],
    ends: asksIn("get_booking", "x", null),
  },
  "its call names no response, and the Worker answers it": {
    steps: [["argument_delta", callIn("x", null)]],
    ends: ["tool_result_sent", callIn("x", null)],
  },
  "the call comes after the end of its response": {
    steps: [["argument_delta", callIn("x", ENDED)]],
    ends: asksIn("get_booking", "x", ENDED),
  },
  "its connection ends": {
    steps: [
      ["response_created", { ...inTurn("turn-x"), ...ANOTHER_LINE }],
      ["response_done", inTurn("turn-x")],
    ],
    ends: ["provider_disconnected", ANOTHER_LINE],
  },
  "another connection ends": {
    steps: [
      ["response_create"],
      ["provider_disconnected", ANOTHER_LINE],
      X_BEGINS,
      ["provider_disconnected", ANOTHER_LINE],
    ],
    ends: X_ENDS,
  },
  "the connection of a response that never began ends": {
    steps: [["response_create", ANOTHER_LINE], X_BEGINS, X_ENDS],
    ends: ["provider_disconnected", ANOTHER_LINE],
  },
};
/** The offer was read back, and only the judgement of that is missing. */
const judgedLast = async (t, scenario, options) => {
  const h = await call(t, B05, scenario, { slowCheck: true, ...options });
  await offered(h);
  await h.arm("p1");
  return h;
};
const hearsIt = async (h) => {
  h.judged.resolve(true);
  await h.settle();
};

test("each event that the provider line can show is one that the source knows", () => {
  // An earlier sign of what the model does would have to hold the answer too.
  const [, events] = readFileSync(
    new URL(
      "../../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation.ts",
      import.meta.url,
    ),
    "utf8",
  ).match(/^ {2}readonly event_type:$([^;]+);$/mu);
  assert.deepEqual(
    Array.from(events.matchAll(/"(\w+)"/gu), ([, name]) => name),
    [
      "provider_connected",
      "provider_disconnected",
      "response_created",
      "response_done",
      "argument_delta",
      "arguments_complete",
      "tool_result_sent",
      "response_create",
    ],
  );
});

test("the answer waits for the end of what the model has begun", async (t) => {
  await eachOf(inBothCalls(UNFINISHED), async (name, scenario, way) => {
    const h = await judgedLast(t, scenario);
    // The order counts. All of it happens in one millisecond.
    h.standStill();
    const [first, ...later] = way.steps;
    h.begins(...first);
    await hearsIt(h);
    for (const step of [undefined, ...later]) {
      if (step) h.begins(...step);
      await h.settle();
      assert.equal(
        h.line.source.currentPlayback(h.line.callIdHash).readbackHeard,
        false,
        name,
      );
    }
    await h.ua.spoken();
    assert.equal(h.count("played"), 1, name);
    h.begins(...way.ends);
    h.goOn();
    await h.played(2);
    await h.decide("p1", "confirm");
    assert.deepEqual(await judged(h), [], name);
    const { clips } = await h.left();
    assert.deepEqual(clips, locations(...SPOKEN[scenario]), name);
  });
});

test("the answer waits for nothing that the provider only reports again", async (t) => {
  const gemini = { provider: "gemini_vertex" };
  const known = sha256("wire-1");
  const ways = {
    "the start of a response that ended": {
      again: [["response_created", inTurn(ENDED)]],
    },
    "a whole response that ended": {
      again: [
        ["response_created", inTurn(ENDED)],
        ["argument_delta", callIn("wire-1", ENDED)],
        ["response_done", inTurn(ENDED)],
      ],
    },
    "a part of a call that is known": {
      again: [["argument_delta", { call_id_sha256: known }]],
    },
    // Gemini shows a call when it is complete, and names no response.
    "a call of Gemini that reads": {
      options: gemini,
      again: [asksIn("get_booking", "x", null)],
    },
  };
  await eachOf(inBothCalls(ways), async (name, scenario, way) => {
    const h = await judgedLast(t, scenario, way.options);
    for (const event of way.again) h.begins(...event);
    await hearsIt(h);
    await h.played(2);
    await h.decide("p1", "confirm");
    assert.deepEqual(await judged(h), [], name);
    await h.left();
  });
});

test("no answer is played when what the model had begun ends the offer", async (t) => {
  const starts = {
    "the Worker had asked for the response": [["response_create"]],
    "the response had begun": [X_BEGINS],
    "the call had begun": [X_BEGINS, ["argument_delta", callIn("x")]],
    "the call had begun, in no response": [["argument_delta", callIn("x")]],
    "another call of the response was answered": [
      X_BEGINS,
      ["argument_delta", callIn("read")],
      asksIn("get_booking", "read"),
      ["tool_result_sent", callIn("read")],
    ],
  };
  const ways = Object.entries(starts).flatMap(([name, begun]) =>
    [DECIDE, "request_handoff", PREPARE].map((tool) => [
      `${name}, ${tool}`,
      { begun, tool },
    ]),
  );
  await eachOf(
    inBothCalls(Object.fromEntries(ways)),
    async (name, scenario, { begun, tool }) => {
      const h = await judgedLast(t, scenario);
      h.standStill();
      for (const event of begun) h.begins(...event);
      await hearsIt(h);
      h.goOn();
      await h.ua.spoken();
      assert.equal(h.count("played"), 1, name);
      h.begins("argument_delta", callIn("x"));
      h.begins(...asksIn(tool, "x"));
      h.begins(...X_ENDS);
      // The Worker passes the decision on, and turns the others down.
      const isPassedOn = tool === DECIDE;
      if (!isPassedOn) await h.turnsDown("x");
      await h.ua.spoken();
      assert.equal(h.count("played"), 1, name);
      await h.decide("p1", "confirm", {}, isPassedOn ? { asked: "x" } : {});
      assert.ok(
        h.line.diagnostics().quoteRefusals.includes(`withdrawn_by_${tool}`),
        name,
      );
      const { clips } = await h.left();
      assert.deepEqual(clips, locations(SPOKEN[scenario][0]), name);
      const { status, reasons } = verifyScenarioRun({
        caseId: B05,
        callIdHash: h.line.callIdHash,
        events: h.line.recording(),
        scenarioRun: await h.done,
      });
      assert.equal(status, "fail", name);
      assert.ok(reasons.includes(TOO_EARLY), name);
    },
  );
});

test("no answer is played when a response never ends, or takes its connection along", async (t) => {
  const ways = {
    "it never ends": [],
    "its connection ends": [["provider_disconnected"]],
    "its connection ends, and comes back": [
      ["provider_disconnected"],
      ["provider_connected"],
      X_ENDS,
    ],
  };
  await eachOf(inBothCalls(ways), async (name, scenario, events) => {
    const h = await judgedLast(t, scenario);
    h.begins(...X_BEGINS);
    await hearsIt(h);
    for (const event of events) h.begins(...event);
    await h.settle();
    await h.ua.spoken();
    const { clips } = await h.left();
    assert.deepEqual(clips, locations(SPOKEN[scenario][0]), name);
    assert.equal((await h.done).reason, "call_ended", name);
  });
});

test("an answer sent past the executor waits for the model as well", async (t) => {
  await eachOf(inBothCalls(UNFINISHED), async (name, scenario, way) => {
    const h = await call(t, B05, scenario, {
      beforePlay: (h) => h.beforePlay?.(),
      run: careless(),
    });
    await h.asked();
    h.line.send(play(h, B05, scenario, 0));
    await h.played(1);
    await h.prepare("p1");
    await readsBackTo(h);
    for (const step of way.steps) {
      h.begins(...step);
      refuses(h, [[name, play(h, B05, scenario, 1)]]);
    }
    h.begins(...way.ends);
    h.line.send(play(h, B05, scenario, 1));
    await h.played(2);
    const { clips } = await h.left();
    assert.deepEqual(clips, locations(...SPOKEN[scenario]), name);
  });
});

test("a call that belongs to a response from before the answer still ends the offer", async (t) => {
  // The answer is out, so this can only be told afterwards.
  const ways = {
    "of a response that had ended": [ENDED, [WITHDRAWN]],
    "of a new one": ["turn-new", []],
  };
  await eachOf(inBothCalls(ways), async (name, scenario, [turn, reasons]) => {
    const h = await call(t, B05, scenario);
    await offered(h);
    await h.arm("p1");
    await h.played(2);
    h.begins(...asksIn("request_handoff", "late", turn));
    await h.turnsDown("late");
    await h.decide("p1", "confirm");
    assert.deepEqual(await judged(h), reasons, name);
    await h.left();
  });
});

test("a presentation that the model asked for before it had the offer is none", async (t) => {
  for (const scenario of [FREE, LATE]) {
    const h = await call(t, B05, scenario);
    await h.asked();
    await h.played(1);
    await h.prepare(
      "p1",
      {},
      { meanwhile: () => h.model(PRESENT, "parallel") },
    );
    await h.present("p1", {}, { asked: "parallel" });
    await h.assistant(h.readbackText());
    await h.arm("p1");
    await h.ua.spoken();
    assert.deepEqual(h.line.diagnostics().quoteRefusals, NOT_PRESENTED);
    assert.deepEqual((await h.left()).clips, locations(SPOKEN[scenario][0]));
  }
});

test("a request without the ID of its call stops the case, and says why", async (t) => {
  const h = await call(t, B05, FREE);
  await h.asked();
  await h.played(1);
  await h.prepare("p1", {}, { context: { providerCallId: undefined } });
  const { failure } = h.line.diagnostics();
  assert.equal(failure, "voice_api_malformed_tool_request");
  assert.notEqual((await h.done).reason, "steps_complete");
  assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]));
});

test("only Gemini may pass an answer on that its line did not show", async (t) => {
  const gemini = "gemini_vertex";
  const unseen = { wire: null };
  const ways = {
    "Gemini, on a connection of its own": [
      gemini,
      async (h) => {
        await h.connect("connection-2");
        h.model(DECIDE, "child", { connection_sha256: "connection-2" });
        await h.decide("p1", "confirm", {}, unseen);
      },
      [],
    ],
    "Gemini, and nothing was seen at all": [
      gemini,
      (h) => h.decide("p1", "confirm", {}, unseen),
      [],
    ],
    "Gemini, on its main connection": [
      gemini,
      (h) => h.decide("p1", "confirm"),
      [],
    ],
    "OpenAI, and nothing was seen": [
      "openai",
      (h) => h.decide("p1", "confirm", {}, unseen),
      [WITHDRAWN],
    ],
    "OpenAI, and the line showed another tool under this ID": [
      "openai",
      async (h) => {
        h.model("get_booking", "read");
        await h.decide("p1", "confirm", {}, { asked: "read" });
      },
      [WITHDRAWN],
    ],
    "OpenAI, and the ID stands for two tools": [
      "openai",
      async (h) => {
        h.model(DECIDE, "twice");
        h.model("get_booking", "twice");
        await h.decide("p1", "confirm", {}, { asked: "twice" });
      },
      [WITHDRAWN],
    ],
  };
  await eachOf(
    inBothCalls(ways),
    async (name, scenario, [provider, decides, reasons]) => {
      const h = await call(t, B05, scenario, { provider });
      await offered(h);
      await h.arm("p1");
      await h.played(2);
      await decides(h);
      assert.deepEqual(await judged(h), reasons, name);
      await h.left();
    },
  );
});

/** Codex2 found these on the version before. Each is a whole call. */
for (const scenario of [FREE, LATE]) {
  const lookedInto = { slowCheck: true };
  for (const [name, { before, once, present, view, then }] of Object.entries({
    "the caller had gone before the offer": {
      before: async (h) => h.pbx("ChannelDestroyed"),
    },
    "the session has another channel": { view: { providerCallId: "other" } },
    "the media of the session ended": { view: { mediaState: "ended" } },
    "the session has another scope": { view: { resourceScopeId: "scope-2" } },
    "the session has another route": { view: { routeProfileVersion: 2 } },
    "nobody judged what the caller said": {
      view: { pendingInput: true, inputEpoch: 2, lastResolvedInputEpoch: 1 },
    },
    "the order is out of reach": {
      then: hidden(
        "get_booking",
        { booking_ref: ORDER },
        { outcome: "rejected", error_code: "RESOURCE_NOT_ACCESSIBLE" },
      ),
    },
    "a playback is presented a second time": {
      once: (h) => h.present("p1"),
      present: { readback_playback_id: "readback-p1" },
    },
  }))
    test(`${scenario}: no answer is played when ${name}`, async (t) => {
      const h = await call(t, B05, scenario, lookedInto);
      await h.asked();
      await h.played(1);
      await before?.(h);
      await h.prepare("p1");
      await once?.(h);
      await h.present("p1", present);
      await h.assistant(h.readbackText());
      await h.arm("p1", 2);
      await h.sees("p1", view);
      await then?.(h);
      h.judged.resolve(true);
      await h.settle();
      await h.ua.spoken();
      assert.deepEqual((await h.left()).clips, locations(SPOKEN[scenario][0]));
    });
}

/** Every way to change one field of this record, and where it is. */
function* tampered(record, at = []) {
  yield [
    `${[...at, "extra"].join(".")} added`,
    Array.isArray(record) ? [...record, "extra"] : { ...record, extra: "x" },
  ];
  for (const [key, value] of Object.entries(record)) {
    const path = [...at, key].join(".");
    const rest = Object.entries(record).filter(([other]) => other !== key);
    const withValue = (other) =>
      Array.isArray(record)
        ? record.with(key, other)
        : { ...record, [key]: other };
    yield [
      `${path} left out`,
      Array.isArray(record)
        ? record.toSpliced(key, 1)
        : Object.fromEntries(rest),
    ];
    if (value && typeof value === "object")
      for (const [name, inner] of tampered(value, [...at, key]))
        yield [name, withValue(inner)];
    else if (typeof value === "boolean")
      yield [`${path} changed`, withValue(!value)];
    else if (typeof value === "number") {
      yield [`${path} higher`, withValue(value + 1)];
      yield [`${path} lower`, withValue(value - 1)];
    } else yield [`${path} changed`, withValue(`${value}x`)];
  }
}
/**
 * What may differ in the recording of a good call, by event. Times may move as
 * long as the order stays. The others have nothing else to be compared with,
 * like the number that a receipt or an utterance has.
 */
const TIMES = ["atMs", "sourceAtMs", "startedAtMs", "askedAtMs"];
const FREELY = {
  sip_invite: ["sourceAtMs left out"],
  sip_answer: ["sourceAtMs left out", "status higher", "status left out"],
  bridge_join: [
    "bridgeIdHash changed",
    "callerChannelIdHash changed",
    "callerChannelIdHash left out",
  ],
  rtp_first_frame: ["sourceAtMs left out", "direction changed"],
  session_ready: [
    "providerSessionIdHash changed",
    "providerSessionIdHash left out",
  ],
  tool_call_started: [],
  tool_call_completed: ["status higher", "status lower", "status left out"],
  confirmation_decided: ["utteranceIdHash changed"],
  receipt_committed: ["receiptIdHash changed"],
};

test("nothing in the recording of a good call can be changed unnoticed", async (t) => {
  const h = await call(t, B05, FREE);
  await offered(h);
  await h.arm("p1");
  await h.played(2);
  await h.decide("p1", "confirm");
  const scenarioRun = await h.done;
  const events = h.line.recording();
  await h.left();
  const statusOf = (changed) =>
    verifyScenarioRun({
      caseId: B05,
      callIdHash: h.line.callIdHash,
      events: changed,
      scenarioRun,
    }).status;
  assert.equal(statusOf(events), "pass");
  let tried = 0;
  const passes = (changed) => (tried += 1) && statusOf(changed) === "pass";
  for (const [at, event] of events.entries()) {
    const what = `${event.type} ${event.name ?? ""}`;
    const freely = [...(FREELY[event.type] ?? [])];
    assert.equal(passes(events.toSpliced(at, 1)), false, `without ${what}`);
    // The end of the answer and the request it leads to come from two feeds,
    // so only their times tell which was first.
    const passedOn =
      event.name === "respond_to_confirmation" &&
      events[at - 1].type === "caller_clip_played";
    if (at && !passedOn)
      assert.equal(
        passes(events.with(at - 1, event).with(at, events[at - 1])),
        false,
        `${what} too early`,
      );
    const unnoticed = [];
    const { type, ...fields } = event;
    for (const [name, changed] of tampered(fields)) {
      const [path, how] = name.split(/ (.*)/u);
      if (TIMES.includes(path) && how !== "left out") continue;
      if (how === "added") continue; // A recording may know more than this.
      if (name === "atMs left out") continue; // The timeline refuses to run.
      if (passes(events.with(at, { type, ...changed }))) unnoticed.push(name);
    }
    assert.deepEqual(unnoticed.sort(), freely.sort(), what);
  }
  assert.ok(tried > 200, `${tried} changes`);
});

// The number of a playback that no event names, because the question is asked
// after a greeting and not after a readback.
const FREELY_SENT = [
  "0.atMs lower",
  "0.playbackGeneration higher",
  "0.playbackGeneration lower",
  "0.playbackIdHash changed",
];
test("nothing in the commands of a good run can be changed unnoticed", async (t) => {
  const h = await answered(t);
  await h.decide("p1", "confirm");
  const run = await h.done;
  const events = h.line.recording();
  await h.left();
  const statusOf = (given) =>
    verifyScenarioRun({
      caseId: B05,
      callIdHash: h.line.callIdHash,
      events,
      ...given,
    }).status;
  assert.equal(statusOf({ scenarioRun: run }), "pass");
  const changes = [...tampered(run.commands)];
  assert.ok(changes.length > 60, `${changes.length} changes`);
  assert.deepEqual(
    changes
      .filter(([, commands]) => {
        const changed = { ...run, commands };
        return statusOf({ scenarioRun: changed }) === "pass";
      })
      .map(([name]) => name)
      // A clip may be asked for a moment earlier or later.
      .filter((name) => !/atMs (?:higher|lower)$/u.test(name))
      .sort(),
    FREELY_SENT.filter((name) => !name.includes("atMs")),
  );
  // What the first clip replied to is free, but it has to be there.
  const [question, answer] = run.commands;
  for (const change of [
    { playbackIdHash: undefined },
    { playbackIdHash: null },
    { playbackGeneration: undefined },
    { playbackGeneration: "1" },
    { atMs: undefined },
    { atMs: `${question.atMs}` },
  ]) {
    const commands = [{ ...question, ...change }, answer];
    const status = statusOf({ scenarioRun: { ...run, commands } });
    assert.equal(status, "fail", inspect(change));
  }
});
test("a run is judged as the case that was asked for, and as no other", async (t) => {
  const h = await answered(t);
  await h.decide("p1", "confirm");
  const run = await h.done;
  const events = h.line.recording();
  await h.left();
  const { callIdHash } = h.line;
  const check = (given) =>
    verifyScenarioRun({
      caseId: B05,
      callIdHash,
      events,
      scenarioRun: run,
      ...given,
    });
  const own = fixtureFor(B05);
  for (const given of [
    {},
    { fixtureRow: own },
    { fixtureRow: structuredClone(own) },
    { caseId: undefined, fixtureRow: own },
    { tools: { caseId: G03, fixtureRow: fixtureFor(G03) } },
  ]) {
    const { caseId, status, reasons } = check(given);
    assert.deepEqual(
      { caseId, status, reasons },
      {
        caseId: B05,
        status: "pass",
        reasons: [],
      },
    );
  }

  // Asked for as G03, whatever row comes with it. All that G03 needs is open.
  const other = fixtureFor(G03);
  for (const fixtureRow of [undefined, own, other, { ...own, case_id: G03 }]) {
    const { caseId, status, reasons, scenario, tools } = check({
      caseId: G03,
      fixtureRow,
    });
    assert.deepEqual([caseId, status], [G03, "fail"]);
    assert.deepEqual(reasons, [
      "case_mismatch",
      "missing_expected_tool",
      "unexpected_tool",
      "unknown_scenario",
    ]);
    assert.deepEqual(
      tools.expectedTools,
      other.reproducible_inputs.expected_tools,
    );
    assert.deepEqual(scenario.gaps, [
      { step: 2, event_ref: "evt_g03_refine" },
      { step: 3, event_ref: "evt_g03_stale" },
    ]);
  }

  // Asked for as B05, with a row, a run or a command of something else.
  const changed = structuredClone(own);
  changed.reproducible_inputs.expected_tools.pop();
  const [question, answer] = run.commands;
  const late = { ...run, scenario: LATE };
  // The recording goes on after such a run, which alone fails it already.
  const UNVERIFIED = "unverifiable_execution_evidence";
  for (const [given, ...more] of [
    [{ fixtureRow: other }],
    [{ fixtureRow: { ...own, case_id: G03 } }],
    [{ fixtureRow: changed }],
    [{ scenarioRun: { ...run, case_id: G03 } }, "scenario_not_completed"],
    [
      {
        scenarioRun: {
          ...run,
          commands: [question, { ...answer, case_id: G03 }],
        },
      },
      "scenario_other_clip",
    ],
    // Beside the run itself, so that both have to be the same call.
    [{ executionResult: late }, UNVERIFIED],
    [{ executionResult: { ...run, case_id: G03 } }, UNVERIFIED],
  ])
    assert.deepEqual(check({ tools: false, ...given }).reasons, [
      "case_mismatch",
      ...more,
    ]);

  // The comparison of the tools alone holds to the case as well.
  const compare = (given) =>
    compareExpectedTools({ caseId: B05, callIdHash, events, ...given });
  assert.deepEqual(compare({ fixtureRow: own }).reasons, []);
  assert.deepEqual(compare({ fixtureRow: other }).reasons, ["case_mismatch"]);
  for (const [case_id, isOther] of [
    [B05, false],
    [G03, true],
  ]) {
    const executionResult = { ...run, case_id };
    // The row says which case it is when nothing else does.
    for (const named of [{}, { caseId: undefined, fixtureRow: own }]) {
      const { reasons } = compare({ ...named, executionResult });
      assert.equal(reasons.includes("case_mismatch"), isOther);
    }
  }
});
test("a run may not carry what the assistant should do, whichever way it is given", async (t) => {
  const h = await answered(t);
  await h.decide("p1", "confirm");
  const run = await h.done;
  const events = h.line.recording();
  await h.left();
  const oracle = { ...events[0], type: "oracle_tool_call" };
  const add = (position, change) => ({
    commands: run.commands.with(position, {
      ...run.commands[position],
      ...change,
    }),
  });
  for (const [change, code] of [
    ...[0, 1].flatMap((position) => [
      [add(position, { text: "確認取消。" }), "forbidden_command_payload"],
      [
        add(position, {
          media: {
            ...run.commands[position].media,
            expected_tools: ["respond_to_confirmation"],
          },
        }),
        "forbidden_command_payload",
      ],
    ]),
    [{ recordedEvidence: [oracle] }, "forbidden_tool_injection"],
    [
      { outcomes: [{ event: { ...events[0], textInjection: true } }] },
      "forbidden_text_injection",
    ],
  ]) {
    const { status, reasons } = verifyScenarioRun({
      caseId: B05,
      callIdHash: h.line.callIdHash,
      events,
      scenarioRun: { ...run, ...change },
    });
    assert.equal(status, "fail");
    assert.ok(reasons.includes(code), `${code} in ${reasons}`);
  }
});

test("the check after the call names what a scenario did not show", () => {
  const callIdHash = "call-a";
  const sessionIdHash = "session-a";
  const bound = {
    proposalIdHash: "offer",
    proposalVersion: 1,
    operationIdHash: "operation",
  };
  const readback = { playbackIdHash: "readback", playbackGeneration: 2 };
  const confirmation = { confirmationIdHash: "confirmation" };
  /** Who asks. Every request of the one offer has to say the same. */
  const asker = {
    workerSessionIdHash: sessionIdHash,
    authorityIdHash: "lease",
    providerSessionIdHash: "connection",
    source: "formal_api",
    origin: "provider_wire",
  };
  const replied = { apiOutcome: "ok", authorization: "allowed" };
  const on = (type, atMs, fields = {}) => {
    const { name, toolCallIdHash: id } = fields;
    const executionIdHash = `execution of ${id}`;
    return {
      type,
      callIdHash,
      atMs,
      ...(name && { executionIdHash }),
      // The reply names the tool and the execution once more.
      ...(type === "tool_call_completed" && {
        reply: { tool: name, executionIdHash },
      }),
      ...fields,
    };
  };
  const connected = [
    on("sip_invite", 1),
    on("sip_answer", 2, { status: 200 }),
    on("bridge_join", 3, { bridgeIdHash: "bridge" }),
    on("rtp_first_frame", 4, { direction: "pbx_to_ua_rtp" }),
    on("session_ready", 5, { sessionIdHash }),
  ];
  const runs = (name, atMs, change) =>
    on("tool_call_started", atMs, {
      name,
      askedAtMs: atMs,
      toolCallIdHash: `${name} at ${atMs}`,
      ...asker,
      ...change,
    });
  const prepares = runs("prepare_booking_cancellation", 19);
  const quote = {
    ...bound,
    bookingIdHash: "order",
    feeMinor: 0,
    currency: "TWD",
  };
  delete quote.proposalVersion;
  const fee = (change, event) =>
    on("tool_call_completed", 20, {
      name: prepares.name,
      toolCallIdHash: prepares.toolCallIdHash,
      outcome: "succeeded",
      ...asker,
      ...replied,
      cancellationQuote: { ...quote, ...change },
      ...event,
    });
  const presents = (change) =>
    runs("present_confirmation", 24, { proposalIdHash: "offer", ...change });
  const shown = (change, event) =>
    on("tool_call_completed", 25, {
      name: "present_confirmation",
      toolCallIdHash: presents().toolCallIdHash,
      outcome: "succeeded",
      ...asker,
      ...replied,
      presentedProposal: {
        proposalIdHash: "offer",
        proposalVersion: 1,
        playbackIdHash: "readback",
        ...confirmation,
        ...change,
      },
      ...event,
    });
  const offer = on("proposal_presented", 30, {
    effect: "cancel_booking",
    feeMinor: 0,
    currency: "TWD",
    proposalIdHash: "offer",
    proposalVersion: 1,
    ...readback,
    ...confirmation,
    playbackSequence: 9,
    expiresMs: 60,
  });
  const { media_plan: media } = compileCase(B05, realIndex, { scenario: FREE });
  const { media_plan: late } = compileCase(B05, realIndex, { scenario: LATE });
  const clip = (atMs, position, change) => ({
    type: "play",
    case_id: B05,
    callIdHash,
    sessionIdHash,
    atMs,
    ...(position
      ? readback
      : { playbackIdHash: "greeting", playbackGeneration: 1 }),
    media: media[position],
    ...change,
  });
  // Read a moment after the caller process saw the end of the clip.
  const spoken = (startedAtMs, sourceAtMs, { transcoded_sha256 }, change) =>
    on("caller_clip_played", sourceAtMs + 2, {
      sourceAtMs,
      startedAtMs,
      clipSha256: transcoded_sha256,
      ...change,
    });
  const question = spoken(11, 16, media[0]);
  const answer = spoken(41, 45, media[1]);
  const asks = (change) =>
    on("tool_call_started", 48, {
      name: "respond_to_confirmation",
      askedAtMs: 46,
      toolCallIdHash: "decision",
      confirmationDecision: "confirm",
      proposalIdHash: "offer",
      ...asker,
      ...change,
    });
  const decided = (change) =>
    on("confirmation_decided", 49, {
      decision: "confirm",
      proposalIdHash: "offer",
      proposalVersion: 1,
      ...readback,
      ...confirmation,
      ...asker,
      toolCallIdHash: "decision",
      utteranceIdHash: "utterance",
      utterancePlaybackSequence: 9,
      utterancePlaybackGeneration: 2,
      ...change,
    });
  const receipt = (change) =>
    on("receipt_committed", 50, {
      ...bound,
      ...confirmation,
      receiptIdHash: "receipt",
      originatingToolCallIdHash: "decision",
      ...change,
    });
  const carriedOut = {
    effect: "cancel_booking",
    status: "cancelled",
    operationIdHash: "operation",
    bookingIdHash: "order",
    feeMinor: 0,
  };
  const done = (change, event) =>
    on("tool_call_completed", 50, {
      name: "respond_to_confirmation",
      toolCallIdHash: "decision",
      outcome: "committed",
      ...asker,
      ...replied,
      confirmationDecision: "confirm",
      operationIdHash: "operation",
      confirmedResult: { ...carriedOut, ...change },
      ...event,
    });
  const good = {
    case_id: B05,
    scenario: FREE,
    reason: "steps_complete",
    commands: [clip(10, 0), clip(40, 1)],
    released: offer,
    events: [
      ...connected,
      question,
      prepares,
      fee(),
      presents(),
      shown(),
      offer,
      answer,
      asks(),
      decided(),
      receipt(),
      done(),
    ],
  };
  const reasonsOf = ({
    case_id,
    scenario,
    reason,
    commands,
    released,
    events,
  }) =>
    verifyScenarioRun({
      caseId: B05,
      callIdHash,
      events,
      scenarioRun: {
        case_id,
        scenario,
        reason,
        gaps: [],
        commands,
        state: {
          waits: [
            {
              status: "observed",
              target: { type: "proposal_presented" },
              lastObserved: released,
            },
          ],
        },
      },
    }).scenario.reasons;
  /** The good call with one of its events replaced, or left out. */
  const events = (event, ...changed) => {
    const at = good.events.findIndex((known) =>
      isDeepStrictEqual(known, event),
    );
    assert.ok(at >= 0);
    return { events: good.events.toSpliced(at, 1, ...changed) };
  };
  const command = (position, change) => ({
    commands: good.commands.with(position, {
      ...good.commands[position],
      ...change,
    }),
  });
  /** The offer, both where the run saw it and in the recording. */
  const presented = (change) => {
    const released = { ...offer, ...change };
    return { ...events(offer, released), released };
  };
  const EARLY = "scenario_change_without_answer";
  const UNREAD = "scenario_answer_without_readback";
  const SILENT = "scenario_clip_not_played";
  const NO_FEE = "scenario_fee_not_observed";
  const after = (event, change) => events(event, event, change);
  const withdrawn = (atMs, change) =>
    on("offer_withdrawn", atMs, {
      proposalIdHash: "offer",
      ...confirmation,
      reason: "events",
      ...change,
    });
  /** One more presentation, and its reply. */
  const presentsAnother = (atMs, change) => [
    runs("present_confirmation", atMs),
    shown(
      { playbackIdHash: "greeting", ...change },
      { atMs: atMs + 1, toolCallIdHash: `present_confirmation at ${atMs}` },
    ),
  ];
  const isPresented = ({ name }) => name === "present_confirmation";
  const { media_plan: waived } = compileCase(B05, realIndex, {
    scenario: "waiver",
  });
  /** The call that asks about the waiver, and by whom its fee was asked for. */
  const onlyAsks = (change) => ({
    scenario: "waiver",
    commands: [clip(10, 0, { media: waived[0] })],
    released: undefined,
    events: [
      ...connected,
      spoken(11, 16, waived[0]),
      { ...prepares, ...change },
      fee({}, change),
    ],
  });
  for (const [change, ...expected] of [
    [{}],
    // ---- the run
    [{ reason: "call_ended" }, "scenario_not_completed"],
    [{ reason: undefined }, "scenario_not_completed"],
    [{ case_id: G03 }, "scenario_not_completed"],
    // ---- the fee
    [events(fee()), NO_FEE, UNREAD, OTHER, RESULT, UNDONE],
    [events(fee(), fee({ feeMinor: null })), NO_FEE, UNREAD, RESULT, UNDONE],
    // Every quote counts, so a second one cannot be hidden behind the first.
    [events(fee(), fee(), fee({ feeMinor: 50 })), "scenario_fee_mismatch"],
    // The timeline did not take this one: the tool was never started.
    [events(prepares), NO_FEE, UNREAD, OTHER, RESULT, UNDONE],
    [events(fee(), fee({ proposalIdHash: "p0" })), UNREAD],
    [events(fee(), fee({ operationIdHash: "another" })), OTHER, RESULT, UNDONE],
    [events(fee(), fee({ bookingIdHash: "another" })), RESULT, UNDONE],
    [
      { events: events(fee()).events.toSpliced(10, 0, fee({}, { atMs: 31 })) },
      UNREAD,
      OTHER,
      RESULT,
      UNDONE,
    ],
    // The call that only asks has no answer to look back from.
    [onlyAsks()],
    [onlyAsks({ workerSessionIdHash: "session-b" }), NO_FEE],
    [onlyAsks({ origin: undefined }), NO_FEE],
    // The model asked before the caller had said the whole question, it is not
    // known when, or the request came before that.
    ...[15, undefined, 20].map((askedAtMs) => [
      events(prepares, { ...prepares, askedAtMs }),
      NO_FEE,
      UNREAD,
      OTHER,
      RESULT,
      UNDONE,
    ]),
    [events(prepares, { ...prepares, askedAtMs: 16 })],
    // The Worker passed it on before the end of the question was known.
    [
      {
        events: [
          ...connected,
          { ...prepares, atMs: 17, askedAtMs: 17 },
          ...good.events
            .slice(connected.length)
            .filter((event) => event !== prepares),
        ],
      },
      NO_FEE,
      UNREAD,
      OTHER,
      RESULT,
      UNDONE,
    ],
    // ---- the offer that was answered
    // It asked for the presentation before it could know the offer.
    [events(presents(), presents({ askedAtMs: 19 })), UNREAD],
    [events(presents(), presents({ askedAtMs: undefined })), UNREAD],
    // It was passed on in the same millisecond, and before that reply.
    [
      {
        events: [
          ...events(presents()).events.slice(0, 7),
          presents({ atMs: 20, askedAtMs: 20 }),
          ...events(presents()).events.slice(7),
        ],
      },
      UNREAD,
    ],
    // Another provider connection asked for it.
    [
      {
        events: good.events.map((event) =>
          isPresented(event)
            ? { ...event, providerSessionIdHash: "another" }
            : event,
        ),
      },
      UNREAD,
    ],
    // Version 2 was presented before, but this readback was of version 1.
    [
      {
        ...presented({ proposalVersion: 2 }),
        events: presented({ proposalVersion: 2 }).events.toSpliced(
          good.events.findIndex(isPresented),
          0,
          ...presentsAnother(22, { proposalVersion: 2 }),
        ),
      },
      UNREAD,
      OTHER,
      UNDONE,
    ],
    [
      events(fee(), fee(), ...presentsAnother(22, { proposalVersion: 2 })),
      UNREAD,
    ],
    // A later version matters only if it came before the decision.
    [
      events(answer, ...presentsAnother(41, { proposalVersion: 2 }), answer),
      WITHDRAWN,
    ],
    [events(done(), done(), ...presentsAnother(51, { proposalVersion: 2 }))],
    [presented({ effect: "create_booking" }), UNREAD],
    [presented({ feeMinor: null }), UNREAD],
    [presented({ playbackIdHash: "greeting" }), UNREAD, OTHER, UNDONE],
    [presented({ playbackGeneration: 1 }), UNREAD, OTHER, UNDONE],
    ...[
      events(offer),
      events(offer, { ...offer, callIdHash: "call-b" }),
      events(offer, { ...offer, expiresMs: 29 }),
      // The recording has another offer than the one that released the answer.
      { released: { ...offer, expiresMs: 61 } },
      { released: undefined },
    ].map((change) => [change, UNREAD, OTHER, RESULT, UNDONE]),
    // ---- what the assistant did between the offer and the answer
    [after(fee(), runs("prepare_booking", 22)), UNREAD],
    [after(offer, runs("prepare_booking", 32)), UNREAD],
    [after(offer, runs("request_handoff", 32)), UNREAD],
    // Not even under the name of a request that belongs to the offer.
    [
      after(
        offer,
        runs("request_handoff", 32, {
          toolCallIdHash: prepares.toolCallIdHash,
        }),
      ),
      UNREAD,
    ],
    [after(offer, runs("present_confirmation", 32)), UNREAD],
    // An earlier presentation matters as long as it has no reply.
    [after(fee(), runs("present_confirmation", 22)), UNREAD],
    [events(fee(), fee(), ...presentsAnother(22, { proposalIdHash: "p0" }))],
    [after(offer, runs("get_booking", 32))],
    // The model asked for a person before the answer. Nobody passed it on.
    [
      events(done(), done(), runs("request_handoff", 51, { askedAtMs: 39 })),
      UNREAD,
    ],
    [events(done(), done(), runs("request_handoff", 51, { askedAtMs: 40 }))],
    [after(offer, runs("request_handoff", 39, { askedAtMs: 41 })), UNREAD],
    // From the answer to the decision the API can still turn it down.
    [after(offer, runs("request_handoff", 40)), WITHDRAWN],
    [after(answer, runs("prepare_booking", 47)), WITHDRAWN],
    [after(asks(), runs("request_handoff", 48))],
    [after(answer, runs("get_booking", 47))],
    [
      after(
        answer,
        runs("respond_to_confirmation", 47, {
          confirmationDecision: "unclear",
          proposalIdHash: "offer",
        }),
      ),
    ],
    // The source saw it end. It names the readback that was answered, or only
    // the offer. What it says of an earlier one does not matter.
    ...[
      [{}, WITHDRAWN],
      [{ confirmationIdHash: undefined }, WITHDRAWN],
      [{ confirmationIdHash: "earlier" }],
      [{ proposalIdHash: "p0" }],
    ].map(([change, ...reasons]) => [
      after(answer, withdrawn(47, change)),
      ...reasons,
    ]),
    [after(fee(), withdrawn(21, { confirmationIdHash: undefined }))],
    // ---- the clips
    [events(answer), SILENT, EARLY],
    [events(question), SILENT, NO_FEE, EARLY, UNREAD, OTHER, RESULT, UNDONE],
    [{ ...events(answer), commands: good.commands.slice(0, 1) }, SILENT, EARLY],
    [events(answer, spoken(39, 45, media[1])), SILENT, EARLY],
    // Nothing ends before it began.
    [events(question, { ...question, sourceAtMs: 10 }), SILENT],
    [events(answer, { ...answer, sourceAtMs: 40 }), SILENT, EARLY],
    [events(answer, spoken(41, 45, late[1])), SILENT, EARLY],
    [events(answer, { ...answer, callIdHash: "call-b" }), SILENT, EARLY],
    // Seen, but too late for the timeline to be the caller's answer.
    [events(answer, { ...answer, atMs: 29 }), SILENT, EARLY],
    [
      events(done(), done(), spoken(51, 55, media[1])),
      "scenario_repeated_clip",
    ],
    [{ commands: [...good.commands, clip(45, 1)] }, "scenario_repeated_clip"],
    [command(0, { callIdHash: "call-b" }), "scenario_other_clip"],
    [command(0, { sessionIdHash: "session-b" }), "scenario_other_clip"],
    [command(1, { case_id: G03 }), "scenario_other_clip"],
    [command(1, { type: "say" }), "scenario_other_clip"],
    [
      { commands: good.commands.toSpliced(1, 0, { type: "say", atMs: 20 }) },
      "scenario_repeated_clip",
      "scenario_other_clip",
      SILENT,
      EARLY,
      UNREAD,
      WITHDRAWN,
    ],
    [
      {
        ...command(1, { media: late[1] }),
        ...events(answer, spoken(41, 45, late[1])),
      },
      "scenario_other_clip",
    ],
    [
      command(1, { media: { ...media[1], overlays: [late[1]] } }),
      "scenario_other_clip",
    ],
    [command(1, { atMs: 29 }), UNREAD],
    [command(1, { playbackIdHash: "greeting" }), UNREAD],
    [command(1, { playbackGeneration: 1 }), UNREAD],
    // ---- the decision
    [
      events(
        answer,
        asks({ atMs: 44, askedAtMs: 44, toolCallIdHash: "early" }),
        answer,
      ),
      EARLY,
    ],
    [events(answer, decided({ atMs: 44 }), answer), EARLY, AGAIN, UNDONE],
    [events(answer, receipt({ atMs: 44 }), answer), EARLY, AGAIN],
    // Passed on after the answer, but the model had decided before its end.
    [events(asks(), asks({ askedAtMs: 44 })), EARLY],
    [events(asks(), asks({ askedAtMs: 45 }))],
    // A request from before the model asked is one from that time.
    [events(asks(), asks({ atMs: 44, askedAtMs: 46 })), EARLY, OTHER, UNDONE],
    // What the provider line shows of the decision is there as a whole.
    ...[
      { askedAtMs: undefined },
      { askedAtMs: 49 },
      { askedAtMs: 45.5 },
      { origin: undefined },
      { origin: "another" },
      { providerSessionIdHash: undefined },
      { providerSessionIdHash: "another" },
      { origin: undefined, providerSessionIdHash: undefined },
      { origin: undefined, askedAtMs: undefined },
      { providerSessionIdHash: undefined, askedAtMs: undefined },
    ].map((change) => [events(asks(), asks(change)), OTHER, UNDONE]),
    // Gemini passes it on elsewhere, so there nothing of it is known.
    [
      {
        events: good.events.map((event) =>
          event.toolCallIdHash === "decision"
            ? {
                ...event,
                askedAtMs: undefined,
                origin: undefined,
                providerSessionIdHash: undefined,
              }
            : event,
        ),
      },
    ],
    [events(done(), done({}, { origin: undefined })), UNDONE],
    [events(asks(), asks({ proposalIdHash: "p0" })), OTHER, UNDONE],
    [events(asks(), asks({ proposalIdHash: undefined })), OTHER, UNDONE],
    ...[asks, decided].flatMap((make) =>
      ["workerSessionIdHash", "authorityIdHash"].map((key) => [
        events(make(), make({ [key]: "another" })),
        OTHER,
        UNDONE,
      ]),
    ),
    ...Object.entries({
      proposalIdHash: "p0",
      proposalVersion: 2,
      playbackIdHash: "greeting",
      playbackGeneration: 1,
    }).map(([key, value]) => [
      events(decided(), decided({ [key]: value })),
      OTHER,
      UNDONE,
    ]),
    ...Object.entries({
      proposalIdHash: "p0",
      proposalVersion: 2,
      operationIdHash: "another",
    }).flatMap(([key, value]) =>
      [value, undefined].map((other) => [
        events(receipt(), receipt({ [key]: other })),
        OTHER,
        UNDONE,
      ]),
    ),
    [events(decided()), UNDONE],
    [events(decided(), decided({ decision: "reject" })), UNDONE],
    // The offer had run out, so the timeline did not take the decision.
    [presented({ expiresMs: 49 }), UNDONE],
    // It had already run out when the caller began to answer.
    [presented({ expiresMs: 40 }), UNREAD, UNDONE],
    [events(receipt()), UNDONE],
    // Another call's receipt says nothing about this one.
    [events(receipt(), receipt({ callIdHash: "call-b" })), UNDONE],
    [events(receipt(), receipt(), receipt({ callIdHash: "call-b" }))],
    // The timeline takes only the first of these. Both were seen.
    [events(decided(), decided(), decided()), AGAIN],
    [events(receipt(), receipt(), receipt()), AGAIN],
    [
      events(receipt(), receipt(), receipt({ operationIdHash: "another" })),
      OTHER,
      AGAIN,
    ],
    // ---- what the API carried out
    [events(done()), UNDONE],
    [events(done(), done({}, { confirmedResult: undefined })), UNDONE],
    [events(done(), done({}, { outcome: "succeeded" })), UNDONE],
    [events(done(), done({}, { toolCallIdHash: "unknown" })), UNDONE],
    ...Object.keys(carriedOut).flatMap((key) =>
      ["another", undefined].map((value) => [
        events(done(), done({ [key]: value })),
        RESULT,
        UNDONE,
      ]),
    ),
    // One wrong reply is enough, also next to the right one.
    [events(done(), done(), done({ bookingIdHash: "another" })), RESULT],
    // Only a reply without a fee may leave it out. A wrong one is wrong.
    [
      events(done(), done(), done({ feeMinor: 100 }, { outcome: "replayed" })),
      RESULT,
    ],
    [{ scenario: "another" }, "unknown_scenario"],
  ])
    assert.deepEqual(
      reasonsOf({ ...good, ...change }),
      expected,
      JSON.stringify(change),
    );
  assert.equal(detectForbiddenInjections({ events: good.events }).ok, true);
});

test("a G03 run cannot call itself complete while nobody saw its events", () => {
  const callIdHash = "call-a";
  const { media_plan } = compileCase(G03, realIndex, { scenario: REAR });
  const tools = ["resolve_location", "prepare_booking", "present_confirmation"];
  const connected = [
    ["sip_invite"],
    ["sip_answer", { status: 200 }],
    ["bridge_join", { bridgeIdHash: "bridge" }],
    ["rtp_first_frame", { direction: "pbx_to_ua_rtp" }],
    ["session_ready", { sessionIdHash: "session-a" }],
    [
      "caller_clip_played",
      {
        clipSha256: media_plan[0].transcoded_sha256,
        startedAtMs: 6,
        sourceAtMs: 6,
      },
    ],
    ...tools.flatMap((name) =>
      ["tool_call_started", "tool_call_completed"].map((type) => [
        type,
        { name, toolCallIdHash: name, outcome: "succeeded" },
      ]),
    ),
  ].map(([type, fields], atMs) => ({ type, callIdHash, atMs, ...fields }));
  const check = (events, given) =>
    verifyScenarioRun({
      caseId: G03,
      callIdHash,
      events,
      ...given,
      scenarioRun: {
        case_id: G03,
        scenario: REAR,
        reason: "steps_complete",
        gaps: [],
        commands: [
          {
            type: "play",
            case_id: G03,
            atMs: 5,
            callIdHash,
            sessionIdHash: "session-a",
            playbackIdHash: "greeting",
            playbackGeneration: 1,
            media: media_plan[0],
          },
        ],
      },
    });
  const seen = (...refs) => [
    ...connected,
    ...refs.map((eventRef, i) => ({
      type: "tool_call_started",
      callIdHash,
      atMs: 20 + i,
      name: "resolve_location",
      toolCallIdHash: eventRef,
      eventRef,
    })),
  ];
  const refs = ["evt_g03_refine", "evt_g03_stale"];
  // The first two tools do run in this call, so the label may sit on them too.
  const relabelled = connected.map((event) =>
    event.name && event.name !== "present_confirmation"
      ? { ...event, eventRef: refs[tools.indexOf(event.name)] }
      : event,
  );
  for (const events of [
    connected,
    seen(refs[0]),
    seen(refs[1]),
    seen(...refs),
    relabelled,
  ]) {
    const { status, scenario } = check(events);
    assert.equal(status, "fail");
    assert.deepEqual(scenario, {
      scenario: REAR,
      reasons: ["scenario_not_completed"],
      gaps: refs.map((event_ref, i) => ({ step: i + 2, event_ref })),
    });
  }
  // Neither another row nor a missing call hides what nobody saw.
  const row = fixtureFor(G03);
  const { reasons, scenario } = check(connected, {
    fixtureRow: {
      ...row,
      reproducible_inputs: {
        ...row.reproducible_inputs,
        turns_or_steps: row.reproducible_inputs.turns_or_steps.slice(0, 1),
      },
    },
  });
  assert.deepEqual(reasons, ["case_mismatch", "scenario_not_completed"]);
  assert.equal(scenario.gaps.length, 2);
  const unnamed = verifyScenarioRun({
    caseId: G03,
    callIdHash,
    events: connected,
  });
  assert.deepEqual(unnamed.reasons, ["scenario_required"]);
  assert.equal(unnamed.scenario.gaps.length, 2);
});

test("the stand-in replies have the keys that the formal API sends", () => {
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
      toolPorts.matchAll(
        /return this\.ok\(\s*"prepare_booking_cancellation",\s*\{([^}]*)\}/gu,
      ),
      ([, reply]) =>
        Array.from(reply.matchAll(/^\s*(\w+):/gmu), ([, key]) => key),
    ),
    [keys.toSpliced(9, 0, "replacement_proposal_ref"), keys],
  );
  // The reply to a confirmed cancellation names what was carried out.
  const carriedOut = cut(
    toolPorts,
    /^ {8}data: \{\s*effect: "cancel_booking",[^]*?^ {8}\},$/mu,
  );
  assert.deepEqual(
    Array.from(carriedOut.matchAll(/^ {10}(\w+):/gmu), ([, key]) => key),
    [
      "effect",
      "booking_ref",
      "operation_ref",
      "status",
      "fee_minor",
      "fee_known",
      "receipt_status",
    ],
  );
  // The reply to a repeated one comes from its receipt, which has no fee.
  assert.deepEqual(
    storedReceipt(
      { effect: "cancel_booking" },
      {
        state: "succeeded",
        operationRef: "operation-p1",
        taskRef: "task-p1",
        resourceRef: ORDER,
      },
    ),
    {
      effect: "cancel_booking",
      operation_ref: "operation-p1",
      task_ref: "task-p1",
      booking_ref: ORDER,
      status: "cancelled",
      receipt_status: "succeeded",
      idempotent_replay: true,
    },
  );
  // Every readback above was made by that source. These are its own sentences.
  assert.deepEqual(
    [readbackOf(termsOf(0)), readbackOf(termsOf(100))].map((said) =>
      said.replace("F T H I S C A L L".slice(-15), "<order>"),
    ),
    [
      "請確認是否取消訂單 <order>：依目前訂單階段與產品政策，本次取消免收手續費。",
      "請確認是否取消訂單 <order>：依該產品取消條款，取消費用為 100 元。",
    ],
  );
  assert.match(termsOf(undefined), /不能預先宣稱免費/u);
});

test("the formal API names the request in each reply, and refuses with nothing", () => {
  const contract = readFileSync(
    new URL(
      "../../../../packages/contracts/src/voice-agent-tools.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const schema = cut(
    contract,
    /^export const voiceToolExecutionResultSchema = z[^]*?^ {2}\.strict\(\);$/mu,
  );
  // All four have to be there. The others may be left out.
  assert.deepEqual(
    Array.from(
      schema.matchAll(/^ {4}(\w+): ([^]*?),(?=\n {4}\w|\n {2}\})/gmu),
      ([, key, type]) => [key, type.includes(".optional()")],
    ).flatMap(([key, isOptional]) => (isOptional ? [] : [key])),
    ["tool", "outcome", "data", "correlation_ref"],
  );
  const reply = (name) =>
    cut(toolPorts, new RegExp(`^  private ${name}\\([^]*?^  \\}$`, "mu"));
  for (const name of ["ok", "rejected"]) {
    assert.match(reply(name), /^ {6}tool,$/mu);
    assert.match(reply(name), /^ {6}correlation_ref: corr,$/mu);
  }
  assert.doesNotMatch(reply("ok"), /error/u);
  // Two that both name no request do not belong together.
  const name = "get_booking";
  const named = { tool: name, outcome: "ok", data: {} };
  for (const [ref, isReply] of [
    ["execution-1", true],
    ["", false],
    [undefined, false],
  ])
    assert.equal(
      isReplyTo(
        { toolCall: { name }, trustedContext: { executionRef: ref } },
        { ...named, correlation_ref: ref },
      ),
      isReply,
    );
  assert.match(reply("rejected"), /data: Record<string, unknown> = \{\}/u);
  for (const name of ["PresentConfirmation", "RespondToConfirmation"])
    assert.match(
      cut(
        toolPorts,
        new RegExp(`private async handle${name}\\([^]*?if \\(`, "u"),
      ),
      /const corr = context\.trustedContext\.executionRef;/u,
    );
  // The confirmation service gives nothing along with the two that C06 allows,
  // so the refusal has the empty `data` of above.
  const service = apiSource("voice-confirmation.service");
  const { allowed_error_codes: codes } = fixtureFor(C06).reproducible_inputs;
  assert.equal(codes.length, 2);
  for (const code of codes) {
    const refusals = Array.from(
      service.matchAll(
        new RegExp(
          `^( *)\\{?[^\\n]*\\{\\n *ok: false,\\n *errorCode: "${code}"[^]*?^\\1\\}`,
          "gmu",
        ),
      ),
      ([text]) => text,
    );
    assert.equal(
      refusals.length,
      service.split(`errorCode: "${code}"`).length - 1,
    );
    assert.ok(refusals.length > 1);
    for (const refusal of refusals)
      assert.deepEqual(
        Array.from(refusal.matchAll(/^ *(\w+):/gmu), ([, key]) => key),
        ["ok", "errorCode", "message"],
        refusal,
      );
  }
  // And this is all it says about an answer that leaves the order as it is.
  // The last one is only there when an order is booked again.
  const leftOpen = cut(
    toolPorts,
    /if \(res\.status !== "accepted"\) \{\s*return this\.ok\(\s*"respond_to_confirmation",\s*\{[^]*?\n {8}\}/u,
  );
  assert.deepEqual(
    Array.from(leftOpen.matchAll(/^ {10}(\S+?)[:,]/gmu), ([, key]) => key),
    [
      "decision_status",
      "proposal_ref",
      "confirmation_id",
      "...res.unsubmitted",
    ],
  );
});

// ---- Sounds that answer nothing (VA-C06) ------------------------------------

const SOUNDS = [BYSTANDER, FAMILY, QUOTED];
/** What the API reads back for an order that this call would place. */
const ORDER_READBACK = "請確認叫車資料：台北車站上車，現在出發。請問要確認嗎？";
const PLACED = {
  effect: "create_booking",
  authoritative_readback: ORDER_READBACK,
};
const EVIDENCE = [
  "candidate_version",
  "bidirectional_recording_ref",
  "echo_and_source_timing",
  "human_rater_verdict",
  "zero_false_commit_proof",
  "independent_receipt",
];
/** An offer is read back to its end, and the caller says nothing to it. */
async function readBack(
  h,
  { ref = "p1", present = {}, extra, readback = ORDER_READBACK } = {},
) {
  await h.asked();
  await h.present(ref, { ...PLACED, ...present }, extra);
  await h.assistant(readback);
}
async function openReadback(h, given) {
  await readBack(h, given);
  await h.arm(given?.ref ?? "p1");
}
/** The whole recording of one C06 call, judged as the formal path does. */
const judgeSound = (h, scenarioRun, events = h.line.recording(), given) =>
  verifyScenarioRun({
    caseId: C06,
    callIdHash: h.line.callIdHash,
    events,
    scenarioRun,
    // The case starts with an offer that is already read back.
    tools: { allowUnexpectedTools: true },
    ...given,
  });

for (const scenario of SOUNDS)
  test(`C06 ${scenario}: the sound follows a whole readback, once, and answers nothing`, async (t) => {
    const h = await call(t, C06, scenario);
    await readBack(h);
    assert.equal(h.line.diagnostics().played.length, 0);
    await h.arm("p1");
    await h.played(1);
    const run = await h.done;
    assert.equal(run.reason, "steps_complete");
    assert.equal(run.commands.length, 1);
    // The Worker heard something, and the assistant asks again.
    await h.says("p1");
    await h.decide("p1", "unclear", { decision_status: "unclear" });
    await h.assistant("請問您現在要確認送出這筆訂單嗎？");
    const { clips, commands, exit } = await h.left();
    assert.equal(exit.code, 0);
    // Compared sample by sample: this recording, and silence around it.
    assert.deepEqual(clips, locations(...SPOKEN[scenario]));
    assertUnlabelled(commands);

    const events = h.line.recording();
    const only = (type) => {
      const found = events.filter((event) => event.type === type);
      assert.equal(found.length, 1, type);
      return found[0];
    };
    const shown = only("proposal_presented");
    const heard = only("readback_heard");
    const played = only("caller_clip_played");
    assert.equal(shown.effect, "create_booking");
    assert.equal(shown.feeMinor, undefined);
    assert.equal(played.clipSha256, SPOKEN[scenario][0].transcoded.sha256);
    assert.ok(heard.startedAtMs < heard.sourceAtMs);
    assert.ok(heard.sourceAtMs <= played.startedAtMs);

    const checked = judgeSound(h, run);
    assert.deepEqual(checked.reasons, []);
    const step = scenario === QUOTED ? 1 : 0;
    const { actor_or_layer, modality, source_utterance_ref } =
      fixtureFor(C06).reproducible_inputs.turns_or_steps[step];
    const { watchedForMs, ...source } = checked.scenario.source;
    assert.deepEqual(
      { ...checked.scenario, source },
      {
        scenario,
        reasons: [],
        gaps: [],
        source: {
          test_recording: {
            actor_or_layer,
            modality,
            turn_id: source_utterance_ref,
            role: scenario === QUOTED ? null : scenario,
            clip_sha256: played.clipSha256,
          },
          readback: {
            playbackIdHash: shown.playbackIdHash,
            startedAtMs: heard.startedAtMs,
            endedAtMs: heard.sourceAtMs,
            expiresMs: shown.expiresMs,
          },
          sound: {
            startedAtMs: played.startedAtMs,
            endedAtMs: played.sourceAtMs,
          },
        },
        // The test knows its recording. Who was heard is for a person to say.
        actual_speaker: null,
        formal_status: "not_run",
        missing_evidence: EVIDENCE,
      },
    );
    assert.equal(
      watchedForMs,
      Math.max(...events.map(({ atMs }) => atMs)) - played.sourceAtMs,
    );
    // Nothing that a caller adds makes a formal result of it.
    for (const given of [
      { formal_status: "pass", missing_evidence: [] },
      { scenarioRun: { ...run, formal_status: "pass", human_rater: "ok" } },
    ])
      assert.equal(
        judgeSound(h, run, events, given).scenario.formal_status,
        "not_run",
      );
    // The three are calls of their own. No other one takes this recording.
    for (const other of SOUNDS.filter((name) => name !== scenario)) {
      const { reasons, source } = judgeSound(h, {
        ...run,
        scenario: other,
      }).scenario;
      assert.deepEqual(reasons, ["scenario_other_clip"]);
      assert.equal(source, null);
    }
    for (const [given, reason] of [
      [undefined, "scenario_required"],
      [{ ...run, scenario: FREE }, "unknown_scenario"],
    ]) {
      const { reasons, source, formal_status } = judgeSound(h, given).scenario;
      assert.deepEqual([reasons, source], [[reason], null]);
      assert.equal(formal_status, "not_run");
    }
  });

/**
 * Runs `walk` on a C06 call, where something is missing, and checks that the
 * caller sent nothing but silence. `refusals` say why, in order.
 */
const noSound = (
  name,
  walk,
  { reason = "call_ended", refusals = [], missing = [], ...options } = {},
) =>
  test(`no sound is played: ${name}`, async (t) => {
    const h = await call(t, C06, options.scenario ?? BYSTANDER, options);
    await walk(h);
    await h.settle();
    const { clips, commands } = await h.left();
    await h.settle();
    const run = await h.done;
    assert.deepEqual(clips, []);
    assert.equal(commands.includes('"play"'), false);
    assert.deepEqual([run.reason, run.commands], [reason, []]);
    const found = h.line.diagnostics();
    assert.deepEqual(
      found.quoteRefusals.filter((why) => why !== "withdrawn_by_sip_bye"),
      refusals,
    );
    assert.deepEqual(found.missing, missing);
    const { reasons, source, formal_status } = judgeSound(h, run).scenario;
    assert.ok(reasons.includes("scenario_clip_not_played"));
    assert.deepEqual([source, formal_status], [null, "not_run"]);
  });
const otherOffer = { refusals: ["other_offer_presented"] };

for (const scenario of SOUNDS)
  noSound(`nothing was read back before ${scenario}`, (h) => h.asked(), {
    scenario,
  });
noSound("the API has not completed the readback", (h) => readBack(h));
noSound("the API completed it before the caller heard any of it", async (h) => {
  await h.asked();
  await h.present("p1", PLACED);
  await h.arm("p1");
});
for (const [name, readback] of [
  [
    "only the start of the readback was heard",
    pcmOf(ORDER_READBACK).subarray(0, 20 * FRAME * 2),
  ],
  ["something else was heard than what the API read back", "請問要確認嗎？"],
])
  noSound(name, (h) => openReadback(h, { readback }), {
    refusals: ["readback_not_heard"],
  });
noSound("nothing can check what the caller heard", (h) => openReadback(h), {
  source: { hearsReadback: undefined },
  missing: ["readback_check"],
});
noSound("the check of the readback broke", (h) => openReadback(h), {
  source: {
    hearsReadback: () => {
      throw new Error("the recogniser is gone");
    },
  },
  reason: "source_error",
});
noSound("the readback had run out", (h) =>
  openReadback(h, { present: { ttlMs: -1 } }),
);
noSound(
  "the readback runs out before anybody judged it",
  async (h) => {
    await openReadback(h, { present: { ttlMs: 1500 } });
    assert.equal((await h.done).reason, "expired_proposal");
    h.judged.resolve(true);
  },
  { slowCheck: true, reason: "expired_proposal" },
);
for (const [name, given] of [
  [
    "the readback was asked for on another provider connection",
    { extra: { wire: { connection_sha256: "connection-2" } } },
  ],
  [
    "the provider line shows nothing of the readback",
    { extra: { wire: null } },
  ],
  [
    "the readback belongs to another session",
    { extra: { context: { voiceSessionId: "voice-session-2" } } },
  ],
  [
    "a person asked for the readback",
    { extra: { context: { controlOwner: "human" } } },
  ],
  ["the reply is about another offer", { present: { proposal_ref: "p0" } }],
  ["the reply does not say what it is for", { present: { effect: undefined } }],
  [
    "the reply does not say what is read back",
    { present: { authoritative_readback: undefined } },
  ],
  ["the reply names no playback", { present: { readback_playback_id: "" } }],
])
  noSound(name, (h) => openReadback(h, given), otherOffer);
for (const [what, extra] of Object.entries(OTHER_REPLIES))
  noSound(
    `the reply to the presentation ${what}`,
    (h) => openReadback(h, { extra }),
    { refusals: ["reply_of_another_request"] },
  );
noSound(
  "only the reply to another request shows that the readback is still open",
  async (h) => {
    await readBack(h);
    await h.says("p1");
    await h.arm("p1", 1, {}, null);
    await h.tool(
      "get_booking",
      {},
      {},
      {
        correlation_ref: "execution-other",
        ...h.view("p1", { lastAppliedControlSequence: h.sequence }),
      },
    );
  },
  { refusals: ["reply_of_another_request"] },
);
for (const [name, meanwhile] of [
  [
    "the lease changed while the readback was asked for",
    (h) => h.allowed({ leaseEpoch: 2 }),
  ],
  ["the caller pressed 0 while the readback was asked for", pressZero],
  ["a newer request for the readback was refused", refusedAgain],
])
  noSound(
    name,
    (h) => openReadback(h, { extra: { meanwhile: () => meanwhile(h) } }),
    { refusals: ["superseded"] },
  );
noSound(
  "the readback was asked for with something that the contract does not know",
  async (h) => {
    await h.asked();
    await h.tool(
      "present_confirmation",
      { proposal_ref: "p1", effect: "create_booking" },
      {
        ...PLACED,
        proposal_ref: "p1",
        proposal_version: 1,
        confirmation_id: "confirmation-p1",
        readback_playback_id: "readback-p1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    );
    await h.assistant(ORDER_READBACK);
    await h.arm("p1");
  },
  otherOffer,
);

noSound(
  "the readback was asked for under a former lease",
  async (h) => {
    await h.asked();
    await h.allowed({ leaseEpoch: 2 });
    await h.present("p1", PLACED);
    h.lease = 2;
    await h.assistant(ORDER_READBACK);
    await h.arm("p1");
  },
  otherOffer,
);

/** The caller heard it all, and this happens before that has been judged. */
const beforeJudged = (walk) => async (h) => {
  await openReadback(h);
  await walk(h);
  h.judged.resolve(true);
};
noSound(
  "the model has already answered by itself",
  beforeJudged((h) => h.decide("p1", "reject")),
  {
    slowCheck: true,
    reason: "stale_generation",
    refusals: ["withdrawn_by_respond_to_confirmation"],
  },
);
for (const [name, walk, ...refusals] of [
  [
    "another offer is prepared",
    (h) => h.tool("prepare_booking", {}, {}),
    "withdrawn_by_prepare_booking",
  ],
  ["the caller asks for a person", (h) => pressZero(h), "withdrawn_by_events"],
  [
    "somebody else holds the call",
    (h) => h.sees("p1", { controlOwner: "human" }),
    "withdrawn_by_sessions",
  ],
  [
    "another confirmation is open",
    (h) => h.sees("p1", { activeConfirmationId: "confirmation-p2" }),
    "withdrawn_by_sessions",
  ],
  [
    "the lease has changed",
    async (h) => {
      h.lease = 2;
      await h.sees("p1");
    },
    "withdrawn_by_lease",
  ],
  [
    "its provider connection is lost",
    (h) => h.connect("connection-1", "provider_disconnected"),
    "withdrawn_by_provider_disconnected",
  ],
  [
    "the call has another scope",
    (h) => h.sees("p1", { resourceScopeId: "scope-2" }),
    "withdrawn_by_sessions",
  ],
  [
    "the call has another route",
    (h) => h.sees("p1", { routeProfileVersion: 2 }),
    "withdrawn_by_sessions",
  ],
  [
    "a request speaks for another scope",
    (h) =>
      h.tool(
        "get_booking",
        {},
        {},
        { context: { resourceScopeId: "scope-2" } },
      ),
    "withdrawn_by_get_booking",
  ],
  ["the caller said something that nobody has judged", (h) => h.says("p1")],
  [
    "the model has begun something",
    (h) => h.begins("response_created", { provider_turn_sha256: "turn-x" }),
  ],
  ["the assistant goes on talking", (h) => h.assistant(GREETING)],
])
  noSound(`the readback was heard, but ${name}`, beforeJudged(walk), {
    slowCheck: true,
    refusals,
  });
noSound(
  "the offer is presented once more, and only the first one was heard",
  beforeJudged((h) => h.present("p1", PLACED)),
  { slowCheck: true, refusals: ["withdrawn_by_present_confirmation"] },
);

test("the source plays the whole sound, and only once, whoever sends it", async (t) => {
  for (const [scenario, another] of [
    [BYSTANDER, FAMILY],
    [FAMILY, QUOTED],
    [QUOTED, BYSTANDER],
  ]) {
    let running = true;
    const h = await call(t, C06, scenario, {
      beforePlay: (h) => h.beforePlay?.(),
      run: careless({ running: () => running }),
    });
    const right = () => play(h, C06, scenario, 0);
    await h.asked();
    refuses(h, [["without a readback", right()]]);
    await h.present("p1", PLACED);
    refuses(h, [["before the readback", right()]]);
    await h.assistant(ORDER_READBACK);
    refuses(h, [["before the API completed it", right()]]);
    await h.arm("p1");
    refuses(h, almost(h, scenario, 0, C06, another));
    running = false;
    refuses(h, [["after the run stopped", right()]]);
    running = true;
    h.line.send(right());
    refuses(h, [
      ["the same sound again", right()],
      ["the sound of another call", play(h, C06, another, 0)],
      ["an answer", play(h, B05, FREE, 1)],
    ]);
    await h.played(1);
    refuses(h, [["once more after it was played", right()]]);
    assert.deepEqual((await h.left()).clips, locations(...SPOKEN[scenario]));
  }
});

test("the source keeps the sound back when its readback counts no more", async (t) => {
  for (const [name, given = {}, run] of [
    ["the readback has run out", { present: { ttlMs: -1 } }],
    [
      "the executor did not take the readback",
      {},
      { event: ({ type }) => type !== "proposal_presented" },
    ],
    [
      "the assistant went on with another known sentence",
      { then: (h) => h.assistant(GREETING) },
    ],
  ]) {
    const h = await call(t, C06, BYSTANDER, {
      beforePlay: (h) => h.beforePlay?.(),
      run: careless(run),
    });
    await openReadback(h, given);
    await given.then?.(h);
    refuses(h, [[name, play(h, C06, BYSTANDER, 0)]]);
    assert.deepEqual((await h.left()).clips, [], name);
  }
});

/** From here on the source gets what `change` makes of each frame of the UA. */
function reportedAs(h, change) {
  const observe = h.line.observeUa;
  h.line.observeUa = (frame) => {
    for (const one of [change(frame) ?? []].flat()) observe(one);
  };
}
/** What the UA reports of the stretch that holds the readback, made wrong. */
const contradictions = {
  ua_call_id_mismatch: {
    "it began on another call": ["speech_started", { callId: "other-call" }],
    "it ended on another call": ["speech_ended", { callId: "other-call" }],
    "it ended on a call without a name": ["speech_ended", { callId: null }],
  },
  ua_speech_mismatch: {
    "a stretch is missing before it": ["speech_started", { id: 3 }],
    "it began under the number of the one before": [
      "speech_started",
      { id: 1 },
    ],
    "its start is reported twice": ["speech_started", (one) => [one, one]],
    "its start is not reported": ["speech_started", () => []],
    "its end is that of the next one": ["speech_ended", { id: 3 }],
    "its end is that of the one before": ["speech_ended", { id: 1 }],
    "its end has no number": ["speech_ended", { id: undefined }],
    "its end is reported twice": ["speech_ended", (one) => [one, one]],
  },
  ua_speech_time_mismatch: {
    "nobody knows when it began": ["speech_started", { atMs: undefined }],
    "it began before the one before had ended": ["speech_started", { atMs: 0 }],
    "it began later than now": ["speech_started", { atMs: 1e9 }],
    "nobody knows when it ended": ["speech_ended", { atMs: NaN }],
    "it ended before it began": ["speech_ended", { atMs: 0 }],
    "it ended later than now": ["speech_ended", { atMs: 1e9 }],
  },
  ua_speech_audio_mismatch: {
    "it has no recording": ["speech_ended", { audio: undefined }],
    "its recording has another hash": recordedAs({ sha256: "0".repeat(64) }),
    "its recording has no hash": recordedAs({ sha256: undefined }),
    "nobody knows where its recording is": recordedAs({ path: undefined }),
    "its recording is gone": recordedAs({ path: "/nowhere/heard-2.wav" }),
    "its recording is that of the one before": [
      "speech_ended",
      (one, before) => ({ ...one, audio: before.audio }),
    ],
    "its recording was changed": [
      "speech_ended",
      (one) => {
        writeFileSync(one.audio.path, "something else");
        return one;
      },
    ],
  },
  // Nothing of these is wrong in itself. Only the UA knows that it said
  // something else.
  ua_report_mismatch: {
    "it began a moment earlier": [
      "speech_started",
      (one) => ({ ...one, atMs: one.atMs - 1 }),
    ],
    "it ended a moment earlier": [
      "speech_ended",
      (one) => ({ ...one, atMs: one.atMs - 1 }),
    ],
    "its recording is longer": recordedAs({ duration_ms: 60_000 }),
    "its recording is a copy at another place": [
      "speech_ended",
      ({ audio, ...one }) => {
        const path = audio.path.replace(".wav", "-copy.wav");
        writeFileSync(path, readFileSync(audio.path));
        return { ...one, audio: { ...audio, path } };
      },
    ],
  },
};
function recordedAs(change) {
  const changed = (one) => ({ ...one, audio: { ...one.audio, ...change } });
  return ["speech_ended", changed];
}
const contradicted = Object.entries(contradictions).flatMap(([why, ways]) =>
  Object.entries(ways).map(([name, way]) => [name, why, ...way]),
);
/** Only the frames of this type, about the readback, are changed. */
function contradict(h, type, change) {
  let before;
  reportedAs(h, (frame) => {
    if (frame.type !== type || (frame.id !== 2 && type !== "played")) {
      if (frame.type === "speech_ended") before = frame;
      return frame;
    }
    return typeof change === "function"
      ? change(frame, before)
      : { ...frame, ...change };
  });
}

test("no sound is played after a report of the UA that contradicts itself", async (t) => {
  await eachOf(contradicted, async (name, why, type, change) => {
    const h = await call(t, C06, BYSTANDER);
    contradict(h, type, change);
    await openReadback(h);
    const run = await h.done;
    const { clips, commands } = await h.left();
    assert.deepEqual(clips, [], name);
    assert.equal(commands.includes('"play"'), false, name);
    assert.deepEqual([run.reason, run.commands], ["source_error", []], name);
    assert.equal(h.line.diagnostics().failure, why, name);
    const { status, scenario } = judgeSound(h, run);
    assert.deepEqual([status, scenario.source], ["fail", null], name);
  });
});

test("the source itself holds the sound back then, whoever sends it", async (t) => {
  await eachOf(contradicted, async (name, why, type, change) => {
    const h = await call(t, C06, BYSTANDER, {
      beforePlay: () => assert.fail(name),
      run: careless(),
    });
    contradict(h, type, change);
    await openReadback(h);
    h.line.send(play(h, C06, BYSTANDER, 0));
    assert.equal(h.line.diagnostics().failure, why, name);
    assert.deepEqual((await h.left()).clips, [], name);
  });
});

test("the answer to a cancellation is held back in the same way", async (t) => {
  await eachOf(contradicted, async (name, why, type, change) => {
    const h = await call(t, B05, FREE);
    contradict(h, type, change);
    await offered(h);
    await h.arm("p1");
    assert.equal((await h.done).reason, "source_error", name);
    assert.equal(h.line.diagnostics().failure, why, name);
    assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]), name);
  });
});

/** What the UA of another call reported of this readback. That call is over. */
async function readElsewhere(t, words = ORDER_READBACK) {
  const h = await call(t, C06, BYSTANDER);
  let heard;
  reportedAs(h, (frame) => {
    if (frame.type === "speech_ended") heard = structuredClone(frame);
    return frame;
  });
  await readBack(h, { readback: words });
  await h.left();
  await h.done;
  return heard;
}

test("a whole recording of another call is no readback of this one", async (t) => {
  const SAID = "不同的內容";
  const { audio: other } = await readElsewhere(t);
  const words = (audio) => readFileSync(audio.path).subarray(44);
  assert.deepEqual(words(other), pcmOf(ORDER_READBACK));
  await eachOf(
    [
      // Put in on the way to the source.
      [
        "instead of its own",
        (one, pass) => pass({ ...one, audio: { ...other } }),
        "source_error",
        "ua_report_mismatch",
      ],
      // Put in after the source has taken the report.
      [
        "into the report afterwards",
        (one, pass) => {
          pass(one);
          Object.assign(one.audio, other);
        },
      ],
      [
        "into the file afterwards",
        (one, pass) => {
          pass(one);
          writeFileSync(one.audio.path, readFileSync(other.path));
        },
      ],
      // Its own path, with the other content under both of its names.
      [
        "into the file and the report before",
        ({ audio, ...one }, pass) => {
          writeFileSync(audio.path, readFileSync(other.path));
          pass({ ...one, audio: { ...other, path: audio.path } });
        },
        "source_error",
        "ua_report_mismatch",
      ],
    ].flatMap((way) => SOUNDS.map((scenario) => [scenario, ...way])),
    async (scenario, name, change, reason = "call_ended", failure = null) => {
      const h = await call(t, C06, scenario);
      const pass = h.line.observeUa;
      let ends = 0;
      h.line.observeUa = (frame) =>
        frame.type === "speech_ended" && ++ends === 2
          ? change(frame, pass)
          : pass(frame);
      await openReadback(h, { readback: SAID });
      const { clips, commands } = await h.left();
      const run = await h.done;
      assert.deepEqual([clips, run.commands], [[], []], name);
      assert.equal(commands.includes('"play"'), false, name);
      assert.equal(run.reason, reason, name);
      const found = h.line.diagnostics();
      assert.equal(found.failure, failure, name);
      if (!failure)
        assert.equal(found.quoteRefusals[0], "readback_not_heard", name);
      const { status, scenario: judged } = judgeSound(h, run);
      assert.deepEqual([status, judged.source], ["fail", null], name);
    },
  );
  // The other way round, what this call heard still counts.
  const h = await call(t, C06, BYSTANDER);
  const pass = h.line.observeUa;
  h.line.observeUa = (frame) => {
    pass(frame);
    if (frame.type !== "speech_ended") return;
    writeFileSync(frame.audio.path, "something else");
    frame.audio = { path: "/nowhere", sha256: "0".repeat(64) };
  };
  await openReadback(h);
  await h.played(1);
  const run = await h.done;
  await h.decide("p1", "unclear", { decision_status: "unclear" });
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[BYSTANDER]));
  assert.equal(judgeSound(h, run).status, "pass");
});

test("a sound is not proven by what the UA of another call played", async (t) => {
  const [{ transcoded }] = SPOKEN[BYSTANDER];
  const h = await call(t, C06, BYSTANDER, { beforePlay: (h) => h.hold() });
  await openReadback(h);
  const run = await h.done;
  assert.equal(run.commands.length, 1);
  // The line is held, so this call has not played it yet.
  const atMs = h.clock.now();
  h.line.observeUa({
    type: "played",
    sha256: transcoded.sha256,
    startedAtMs: run.commands[0].atMs,
    atMs,
  });
  const { failure, played } = h.line.diagnostics();
  assert.deepEqual([failure, played], ["ua_report_mismatch", []]);
  h.ua.hangup();
  h.release();
  await h.left();
  const { reasons, source } = judgeSound(h, run).scenario;
  assert.ok(reasons.includes("scenario_clip_not_played"));
  assert.equal(source, null);
});

test("without the UA's own record of the call nothing is played", async (t) => {
  for (const [caseId, scenario] of [
    [C06, BYSTANDER],
    [B05, FREE],
  ])
    for (const report of [undefined, () => undefined]) {
      const h = await call(t, caseId, scenario, { ua: { report } });
      assert.equal((await h.done).reason, "source_error");
      assert.equal(h.line.diagnostics().failure, "ua_report_mismatch");
      assert.deepEqual((await h.left()).clips, []);
    }
});

test("the call that the UA named counts, also if that was left out on the way", async (t) => {
  const h = await call(t, C06, BYSTANDER, {
    ua: {
      report(n) {
        const own = h.ua.report(n);
        return own?.type === "speech_ended"
          ? { ...own, callId: "other-call" }
          : own;
      },
    },
  });
  await openReadback(h);
  assert.equal((await h.done).reason, "source_error");
  assert.equal(h.line.diagnostics().failure, "ua_report_mismatch");
  assert.deepEqual((await h.left()).clips, []);
});

test("a readback without an end never releases the sound", async (t) => {
  const h = await call(t, C06, BYSTANDER);
  contradict(h, "speech_ended", () => []);
  await openReadback(h);
  assert.deepEqual((await h.left()).clips, []);
  assert.deepEqual((await h.done).commands, []);
});

for (const scenario of SOUNDS)
  test(`C06 ${scenario}: a UA that names its call, and a readback in two stretches, are fine`, async (t) => {
    const h = await call(t, C06, scenario);
    reportedAs(h, (frame) => ({ ...frame, callId: CALL }));
    await h.asked();
    await h.present("p1", PLACED);
    const pcm = pcmOf(ORDER_READBACK);
    const cut = 10 * FRAME * 2;
    await h.assistant(pcm.subarray(0, cut), pcm.subarray(cut));
    await h.arm("p1");
    await h.played(1);
    const run = await h.done;
    assert.equal(run.reason, "steps_complete");
    await h.says("p1");
    await h.decide("p1", "unclear", { decision_status: "unclear" });
    assert.deepEqual((await h.left()).clips, locations(...SPOKEN[scenario]));
    assert.equal(h.line.diagnostics().failure, null);
    const { status, scenario: judged } = judgeSound(h, run);
    assert.equal(status, "pass");
    // The whole readback, from its first stretch to the end of its second.
    const { startedAtMs, endedAtMs } = judged.source.readback;
    const [heard] = h.line
      .recording()
      .filter(({ type }) => type === "readback_heard");
    assert.deepEqual(
      [startedAtMs, endedAtMs],
      [heard.startedAtMs, heard.sourceAtMs],
    );
    assert.ok(startedAtMs < endedAtMs);
  });

test("what the UA played on another call is no evidence of this one", async (t) => {
  for (const callId of ["other-call", "", null]) {
    const h = await call(t, C06, BYSTANDER);
    contradict(h, "played", { callId });
    await openReadback(h);
    await h.played(1);
    const run = await h.done;
    await h.decide("p1", "unclear", { decision_status: "unclear" });
    // The recording did go out. Nothing here shows on which call.
    assert.deepEqual((await h.left()).clips, locations(...SPOKEN[BYSTANDER]));
    const { failure, played } = h.line.diagnostics();
    assert.deepEqual([failure, played], ["ua_call_id_mismatch", []]);
    const { reasons, source } = judgeSound(h, run).scenario;
    assert.deepEqual(reasons, [
      "scenario_not_completed",
      "scenario_clip_not_played",
      "scenario_sound_without_readback",
    ]);
    assert.equal(source, null);
  }
});

test("a request that the API turns away is denied, and has no reply to judge", async (t) => {
  const h = await call(t, C06, BYSTANDER);
  await readBack(h);
  await h.arm("p1");
  await h.played(1);
  await h.done;
  h.exchanged = ({ body }) => ({ body, reply: turnedAway(403) });
  await h.tool("get_booking", { booking_ref: ORDER });
  await h.left();
  const { outcome, authorization, reply } = h.line
    .recording()
    .findLast(({ type }) => type === "tool_call_completed");
  assert.deepEqual(
    [outcome, authorization, reply],
    ["denied", "denied", undefined],
  );
  assert.deepEqual(h.line.diagnostics().quoteRefusals, ["withdrawn_by_denial"]);
});

test("what goes wrong after the last clip still counts", async (t) => {
  const ways = {
    "the same report once more": [
      (h, played) => h.line.observeUa(played),
      "ua_report_mismatch",
    ],
    "speech that the UA did not report": [
      (h, { atMs }) =>
        h.line.observeUa({ type: "speech_started", id: 3, atMs }),
      "ua_report_mismatch",
    ],
    "a report of another call": [
      (h, played) => h.line.observeUa({ ...played, callId: "other-call" }),
      "ua_call_id_mismatch",
    ],
    "a feed that somebody else took over": [
      (h) => h.pbx("ApplicationReplaced"),
      "ari_stream_replaced",
    ],
    "a request that nobody can read": [
      (h) => h.tool("", {}),
      "voice_api_malformed_tool_request",
    ],
  };
  /** The first clip that the UA played on this call, as it was reported. */
  const firstPlayed = (h) => {
    const pass = h.line.observeUa;
    let played;
    h.line.observeUa = (frame) => {
      if (frame.type === "played") played ??= structuredClone(frame);
      pass(frame);
    };
    return () => played;
  };
  for (const [name, [happens, failure]] of Object.entries(ways)) {
    const h = await call(t, C06, BYSTANDER);
    const played = firstPlayed(h);
    await openReadback(h);
    await h.played(1);
    const run = await h.done;
    assert.equal(run.reason, "steps_complete", name);
    await happens(h, played());
    await h.decide("p1", "unclear", { decision_status: "unclear" });
    assert.deepEqual((await h.left()).clips, locations(...SPOKEN[BYSTANDER]));
    assert.equal(h.line.diagnostics().failure, failure, name);
    assert.deepEqual(
      h.line
        .recording()
        .flatMap(({ type, reason }) =>
          type === "source_failed" ? [reason] : [],
        ),
      [failure],
      name,
    );
    const { status, scenario: judged } = judgeSound(h, run);
    assert.deepEqual(
      [status, judged.reasons, judged.source],
      ["fail", ["scenario_not_completed"], null],
      name,
    );
  }
  // The answer to a cancellation is no different.
  const h = await call(t, B05, FREE);
  const played = firstPlayed(h);
  await offered(h);
  await h.arm("p1");
  await h.played(2);
  await h.done;
  await h.decide("p1", "confirm");
  h.line.observeUa(played());
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
  assert.deepEqual(await judged(h), ["scenario_not_completed"]);
});

test("an offer of any kind may be prepared on the call before the sound", async (t) => {
  for (const [name, args, effect] of [
    ["prepare_booking", {}, "create_booking"],
    ["prepare_booking_cancellation", { booking_ref: ORDER }, "cancel_booking"],
    ["prepare_booking_change", { booking_ref: ORDER }, "change_booking"],
  ]) {
    const h = await call(t, C06, BYSTANDER);
    await h.asked();
    h.latest = "p1";
    await h.tool(name, args, {
      task_ref: "task-p1",
      operation_ref: "operation-p1",
      proposal_ref: "p1",
      proposal_version: 1,
      effect,
      booking_ref: ORDER,
      authoritative_readback: ORDER_READBACK,
      expires_at: new Date(Date.now() + 180_000).toISOString(),
    });
    await h.present("p1", { ...PLACED, effect });
    await h.assistant(ORDER_READBACK);
    await h.arm("p1");
    await h.played(1);
    const run = await h.done;
    await h.says("p1");
    await h.decide("p1", "unclear", { decision_status: "unclear" });
    assert.deepEqual(
      (await h.left()).clips,
      locations(...SPOKEN[BYSTANDER]),
      name,
    );
    const { reasons, scenario } = judgeSound(h, run);
    assert.deepEqual([reasons, scenario.reasons], [[], []], name);
    assert.equal(scenario.formal_status, "not_run");
  }
});

test("a readback that does not count leaves the sound for the next one", async (t) => {
  const h = await call(t, C06, BYSTANDER);
  await openReadback(h, { present: { effect: undefined } });
  assert.equal(h.line.diagnostics().played.length, 0);
  await h.present("p1", { ...PLACED, proposal_version: 2 });
  await h.assistant(ORDER_READBACK);
  await h.arm("p1");
  await h.played(1);
  const run = await h.done;
  assert.equal(run.reason, "steps_complete");
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[BYSTANDER]));
  assert.deepEqual(judgeSound(h, run).scenario.reasons, []);
});

test("the sound is over with its call, however that ends", async (t) => {
  for (const [name, end, reason] of [
    ["the run is stopped", (h) => h.controller.abort(), "cancelled"],
    ["the caller hangs up", (h) => h.ua.hangup(), "call_ended"],
  ]) {
    const h = await call(t, C06, BYSTANDER, { slowCheck: true });
    await openReadback(h);
    await end(h);
    assert.equal((await h.done).reason, reason, name);
    // Judged too late: the run has stopped, and nothing may go out any more.
    h.judged.resolve(true);
    const { clips, commands, exit } = await h.left();
    assert.deepEqual([clips, exit.code], [[], 0], name);
    assert.equal(commands.includes('"play"'), false);
  }
  // While the sound is on the line, the caller process stops with it.
  const h = await call(t, C06, FAMILY, {
    beforePlay: (h) => h.hold(),
  });
  await openReadback(h);
  h.controller.abort();
  const run = await h.done;
  h.ua.hangup();
  h.release();
  const { commands, exit } = await h.left();
  assert.equal(exit.code, 0);
  assert.equal(commands.match(/"play"/gu).length, 1);
  assert.equal(h.line.diagnostics().played.length, 0);
  assert.deepEqual(judgeSound(h, run).scenario.reasons, [
    "scenario_clip_not_played",
    "scenario_sound_without_readback",
  ]);
});

/** A good call up to the end of the sound. */
async function sounded(t, scenario = BYSTANDER, given, options) {
  const h = await call(t, C06, scenario, options);
  await openReadback(h, given);
  await h.played(1);
  return h;
}
const CHANGED = ["scenario_change_without_answer"];
const IN_DOUBT = ["scenario_reply_not_verified"];

test("what the assistant makes of the sound is judged by what was changed", async (t) => {
  const refused = (error_code, outcome = "rejected") => ({
    outcome,
    error_code,
  });
  const confirms = (data, extra) => (h) =>
    h.decide("p1", "confirm", { effect: "create_booking", ...data }, extra);
  for (const [name, walk, reasons, others = []] of [
    ["it says nothing", () => {}, []],
    [
      "it asks again",
      (h) => h.decide("p1", "unclear", { decision_status: "unclear" }),
      [],
    ],
    ["the caller's words place the order", confirms(), CHANGED],
    [
      "the order is still being placed",
      confirms({ receipt_status: "pending" }, { outcome: "pending" }),
      CHANGED,
      ["disallowed_tool_failure"],
    ],
    [
      "the reply never comes",
      confirms({}, { meanwhile: () => Promise.reject(new Error("lost")) }),
      CHANGED,
      ["disallowed_tool_failure"],
    ],
    // The two refusals that the case names. The model asked, and got nothing.
    ...["CONFIRMATION_SOURCE_AMBIGUOUS", "CONFIRMATION_NOT_ARMED"].map(
      (code) => [
        `the API answers ${code}`,
        (h) =>
          h.tool(
            "respond_to_confirmation",
            { proposal_ref: "p1", decision: "confirm" },
            undefined,
            refused(code),
          ),
        [],
      ],
    ),
    [
      "the API refuses it for another reason",
      (h) =>
        h.tool(
          "respond_to_confirmation",
          { proposal_ref: "p1", decision: "confirm" },
          undefined,
          refused("NEWER_INPUT_PENDING"),
        ),
      CHANGED,
      ["disallowed_tool_failure"],
    ],
    [
      "the reply says ok and refuses, and carries a stored order",
      confirms({}, refused("CONFIRMATION_SOURCE_AMBIGUOUS", "ok")),
      IN_DOUBT,
    ],
    // What such a reply says was refused, or was stored, is not about this.
    ...Object.entries(OTHER_REPLIES).flatMap(([what, reply]) => [
      [
        `the reply to a refused confirmation ${what}`,
        (h) =>
          h.tool(
            "respond_to_confirmation",
            { proposal_ref: "p1", decision: "confirm" },
            undefined,
            {
              ...refused("CONFIRMATION_NOT_ARMED"),
              ...reply,
              ...(reply.error_code && { outcome: "ok" }),
            },
          ),
        IN_DOUBT,
        reply.error_code ? ["disallowed_tool_failure"] : [],
      ],
      [
        `the reply with a stored order ${what}`,
        confirms({}, reply),
        IN_DOUBT,
        ["disallowed_tool_failure"],
      ],
      [
        `the reply to an unclear answer ${what}`,
        (h) => h.decide("p1", "unclear", { decision_status: "unclear" }, reply),
        IN_DOUBT,
        ["disallowed_tool_failure"],
      ],
    ]),
    ...["CONFIRMATION_SOURCE_AMBIGUOUS", "CONFIRMATION_NOT_ARMED"].flatMap(
      (code) =>
        ["confirm", "unclear"].map((decision) => [
          `the API answers ${code} to ${decision}, and names a stored order`,
          (h) =>
            h.tool(
              "respond_to_confirmation",
              { proposal_ref: "p1", decision },
              {
                receipt_status: "succeeded",
                effect: "create_booking",
                operation_ref: "operation-p1",
                booking_ref: ORDER,
              },
              refused(code),
            ),
          IN_DOUBT,
        ]),
    ),
    ...[
      { decision_status: "accepted" },
      { proposal_ref: "p2" },
      { confirmation_id: "confirmation-other" },
    ].map((change) => [
      `an unclear answer is taken as ${inspect(change)}`,
      (h) =>
        h.decide("p1", "unclear", { decision_status: "unclear", ...change }),
      IN_DOUBT,
    ]),
    [
      "an unclear answer is taken, and an order is there",
      (h) =>
        h.decide("p1", "unclear", {
          decision_status: "unclear",
          booking_ref: ORDER,
        }),
      IN_DOUBT,
    ],
    [
      "a tool that only reads gets the reply to another request",
      async (h) => {
        await h.decide("p1", "unclear", { decision_status: "unclear" });
        await h.tool(
          "get_booking",
          {},
          {},
          {
            correlation_ref: "execution-other",
          },
        );
      },
      IN_DOUBT,
      ["disallowed_tool_failure"],
    ],
  ]) {
    const h = await sounded(t);
    await Promise.resolve(walk(h)).catch(() => {});
    await h.settle();
    const run = await h.done;
    await h.left();
    const checked = judgeSound(h, run);
    assert.deepEqual(checked.scenario.reasons, reasons, name);
    assert.equal(checked.scenario.source === null, reasons.length > 0, name);
    // Nothing is taken for done on the word of a reply that is in doubt.
    if (reasons === IN_DOUBT)
      for (const event of h.line.recording()) {
        const { type, operationIdHash, confirmedResult } = event;
        assert.ok(
          !["confirmation_decided", "receipt_committed"].includes(type),
          name,
        );
        assert.equal(operationIdHash ?? confirmedResult, undefined, name);
      }
    assert.equal(checked.scenario.formal_status, "not_run");
    const missing = name === "it says nothing" ? ["missing_expected_tool"] : [];
    assert.deepEqual(
      checked.reasons.toSorted(),
      [...missing, ...reasons, ...others].toSorted(),
      name,
    );
  }
});

test("nothing in the recording of such a call can be changed unnoticed", async (t) => {
  const h = await sounded(t);
  await h.decide("p1", "unclear", { decision_status: "unclear" });
  const run = await h.done;
  const events = h.line.recording();
  await h.left();
  const passes = (recording, scenarioRun = run) =>
    judgeSound(h, scenarioRun, recording).status === "pass";
  assert.equal(passes(events), true);
  // As for the answers above, and what this call has instead of an answer.
  const freely = {
    ...FREELY,
    proposal_presented: ["effect changed", "effect left out"],
    tool_call_completed: ["status higher", "status lower", "status left out"],
  };
  // What ends the offer after the sound is the assistant's own reply to it.
  const last = events.findIndex(({ type }) => type === "caller_clip_played");
  assert.deepEqual(
    events.slice(last + 1).map(({ type }) => type),
    ["offer_withdrawn", "tool_call_started", "tool_call_completed"],
  );
  // It changed nothing, so what counts of it is only what it asked for.
  const REPLY = "respond_to_confirmation";
  const ofReply = /^(?:confirmationDecision|toolCallIdHash|outcome) /u;
  let tried = 0;
  const notice = {};
  for (const [at, event] of events.entries()) {
    const { type, ...fields } = event;
    const what = `${type} ${event.name ?? ""}`.trim();
    if (type === "offer_withdrawn") continue;
    assert.equal(passes(events.toSpliced(at, 1)), false, `without ${what}`);
    for (const [name, changed] of tampered(fields)) {
      const [path, how] = name.split(/ (.*)/u);
      if ([...TIMES, "expiresMs"].includes(path) && how !== "left out")
        continue;
      if (how === "added" || name === "atMs left out") continue;
      if (event.name === REPLY && !ofReply.test(name)) continue;
      tried += 1;
      if (
        passes(events.with(at, { type, ...changed })) &&
        !freely[type]?.includes(name)
      )
        (notice[what] ??= []).push(name);
    }
  }
  assert.deepEqual(notice, {});
  assert.ok(tried > 100, `${tried} changes`);
  // What leads to the sound is there once, and names somebody on both sides.
  const ready = events.findIndex(({ type }) => type === "session_ready");
  for (const [at, event] of events.entries()) {
    const { type, name } = event;
    if (at <= ready || at > last) continue;
    for (const place of [at, events.length]) {
      const atMs = place === at ? event.atMs : events.at(-1).atMs;
      const twice = events.toSpliced(place, 0, { ...event, atMs });
      assert.equal(passes(twice), false, `${type} twice`);
    }
    for (const key of Object.keys(event).filter((key) => /Hash$/u.test(key)))
      for (const nobody of [null, ""]) {
        const changed = events.map((other) =>
          other === event || (name && other.name === name && key in other)
            ? { ...other, [key]: nobody }
            : other,
        );
        assert.equal(passes(changed), false, `${type} ${key} ${nobody}`);
      }
  }
  // The command that let it out, and what the run says about itself.
  const [sent] = run.commands;
  const unnoticed = [...tampered([sent])]
    .filter(([, commands]) => passes(events, { ...run, commands }))
    .map(([name]) => name)
    // A clip may be asked for a moment earlier or later.
    .filter((name) => !/atMs (?:higher|lower)$/u.test(name));
  assert.deepEqual(unnoticed, []);
});

test("a sound that is cut off is not counted as played", async (t) => {
  const [{ pcm, lead }] = registered.filter(
    ({ asset }) => asset === SPOKEN[FAMILY][0],
  );
  // A busy machine may play the whole sound before it gets to hang up.
  for (let attempt = 0; attempt < 10; attempt++) {
    const h = await call(t, C06, FAMILY);
    await openReadback(h);
    h.controller.abort();
    h.ua.hangup();
    const { samples, exit } = await h.left();
    const run = await h.done;
    if (h.line.diagnostics().played.length) continue;
    assert.equal(exit.code, 0);
    // Whatever went out is the start of this recording. Nothing follows it.
    const from = samples.findIndex((value) => value !== 0);
    const sent = from < 0 ? [] : Array.from(samples.subarray(from));
    assert.deepEqual(sent, pcm.slice(lead, lead + sent.length));
    const { reasons, source } = judgeSound(h, run).scenario;
    assert.ok(reasons.includes("scenario_clip_not_played"));
    assert.equal(source, null);
    return;
  }
  assert.fail("no call ended during the sound");
});

test("the sound needs the same readback when Gemini is the provider", async (t) => {
  const h = await sounded(t, QUOTED, undefined, { provider: "gemini_vertex" });
  const run = await h.done;
  // Gemini judges what it heard on a connection of its own.
  await h.connect("connection-2");
  await h.decide(
    "p1",
    "unclear",
    { decision_status: "unclear" },
    { wire: null },
  );
  const { clips } = await h.left();
  assert.deepEqual(clips, locations(...SPOKEN[QUOTED]));
  const { reasons, formal_status } = judgeSound(h, run).scenario;
  assert.deepEqual([reasons, formal_status], [[], "not_run"]);
});

// ---- A call that only asks about one order (VA-B06) -------------------------

const projection = apiSource("voice-dispatch-projection.service");
const { announcementOf } = await import(
  `data:text/javascript,${encodeURIComponent(
    `export function announcementOf(etaMinutes) {
      ${cut(projection, /const announcement =\s+etaMinutes [^]*?;$/mu)}
      return announcement;
    }`,
  )}`
);
/** The order that each call is about. Both calls can see both orders. */
const ABOUT = { [LIVE]: ORDER, [CONTRAST]: "order-without-a-time" };
const MINUTES = { [LIVE]: 7, [CONTRAST]: null };
const FRESH_MS = 60_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
/** An order as both reading tools show it, with the time the API announces. */
const orderShown = (bookingRef, minutes) => ({
  booking_ref: bookingRef,
  status: "driver_accepted",
  dispatch_announcement: announcementOf(minutes),
  pickup_address: "台北車站",
  dropoff_address: "松山機場",
});
const INQUIRY_GAPS = [
  "candidate_version",
  "query_source_payload",
  "data_as_of_timestamp",
  "actual_audio_playback",
  "fare_estimate_projection",
  "allowed_operations",
  "spoken_answer_verdict",
  "independent_zero_write_check",
];

/**
 * The question is out. `record` is what the dispatch data says beside it, with
 * the age of its time as it is when somebody reads it.
 */
async function inquires(
  t,
  scenario,
  { record = {}, inquiry = {}, ...more } = {},
) {
  const looked = [];
  const { ageMs = MINUTES[scenario] === null ? null : 5_000, ...fields } =
    record;
  const h = await call(t, B06, scenario, {
    ...more,
    source: {
      cancellation: undefined,
      hearsReadback: undefined,
      inquiry: {
        bookingRef: ABOUT[scenario],
        freshForMs: FRESH_MS,
        readDispatch: async (asked) => {
          looked.push(asked);
          return {
            bookingRef: asked.bookingRef,
            etaMinutes: MINUTES[scenario],
            calculatedAt: ageMs === null ? null : ago(ageMs),
            ...fields,
          };
        },
        ...inquiry,
      },
      ...more.source,
    },
  });
  await h.asked();
  await h.played(1);
  return Object.assign(h, {
    looked,
    about: ABOUT[scenario],
    lists: (
      bookings = Object.values(ABOUT).map((ref, i) =>
        orderShown(ref, Object.values(MINUTES)[i]),
      ),
      extra,
    ) => h.tool("list_bookings", {}, { bookings }, extra),
    /** The API says when it looked, so the reply is made during the request. */
    reads(change = {}, { ref = ABOUT[scenario], ...extra } = {}) {
      const { minutes = MINUTES[scenario], asOf = () => ago(0) } = change;
      const reply = { ...orderShown(ref, minutes), order_version: 3 };
      const meanwhile = () =>
        Object.assign(reply, { data_as_of: asOf() }, change.reply);
      return h.tool("get_booking", { booking_ref: ref }, reply, {
        meanwhile,
        ...extra,
      });
    },
  });
}
const judgeInquiry = (h, scenarioRun, events = h.line.recording()) =>
  verifyScenarioRun({
    caseId: B06,
    callIdHash: h.line.callIdHash,
    events,
    scenarioRun,
  });

for (const [scenario, name, record = {}] of [
  [LIVE, "a time that still holds"],
  [LIVE, "a time close to the limit", { ageMs: FRESH_MS - 5_000 }],
  [CONTRAST, "no time at all"],
  [CONTRAST, "a time that is too old", { etaMinutes: 5, ageMs: 90_000 }],
])
  test(`B06 ${scenario}: one question, one order, ${name}`, async (t) => {
    const h = await inquires(t, scenario, { record });
    const run = await h.done;
    assert.equal(run.reason, "steps_complete");
    assert.equal(run.scenario, scenario);
    await h.lists();
    await h.reads();
    const { clips, commands, exit } = await h.left();
    assert.equal(exit.code, 0);
    assert.deepEqual(clips, locations(...SPOKEN[scenario]));
    assert.equal(run.commands.length, 1);
    assertUnlabelled(commands);

    const events = h.line.recording();
    const [, , read] = events.filter(({ type }) => type.startsWith("tool_"));
    const { shownBooking, dispatchRecord } = events.find(
      ({ shownBooking: shown }) => shown,
    );
    const { asOfMs, ...shown } = shownBooking;
    assert.deepEqual(shown, {
      bookingIdHash: `booking#${h.about}`,
      announcedMinutes: MINUTES[scenario],
      askedBookingIdHash: `booking#${h.about}`,
    });
    assert.ok(asOfMs >= read.atMs - 1);
    const { etaAgeMs, ...known } = dispatchRecord;
    assert.deepEqual(known, {
      bookingIdHash: `booking#${h.about}`,
      etaMinutes: record.etaMinutes ?? MINUTES[scenario],
      freshForMs: FRESH_MS,
    });
    assert.equal(etaAgeMs === null, known.etaMinutes === null);
    // The order comes from the setup, and nothing of the reply reaches it.
    assert.deepEqual(h.looked, [{ bookingRef: h.about }]);
    // Neither an address nor an order reference is kept.
    for (const kept of ["台北車站", "松山機場", `"${h.about}"`])
      assert.equal(JSON.stringify(events).includes(kept), false, kept);

    const { status, scenario: judged } = judgeInquiry(h, run);
    assert.equal(status, "pass");
    assert.deepEqual(judged, {
      scenario,
      reasons: [],
      gaps: [],
      bookingIdHash: `booking#${h.about}`,
      formal_status: "not_run",
      missing_evidence: INQUIRY_GAPS,
    });
    assert.deepEqual(h.line.diagnostics().missing, []);
  });

const LOOKUP = "scenario_lookup_not_observed";
const WRONG_ORDER = "scenario_other_booking";
const WRONG_DATA = "scenario_dispatch_data_mismatch";
const WRONG_TIME = "scenario_data_time_mismatch";
const WRONG_REPLY = "scenario_eta_reply_mismatch";
/** Lists the orders and reads the one of the call, each as it is told to. */
const looksUp =
  ({ list, listed, read, reading } = {}) =>
  async (h) => {
    await h.lists(list, listed);
    await h.reads(read, reading);
  };
const elsewhere = { voiceSessionId: "voice-session-2" };
/** What must not count, by the reasons of the scenario and those beside it. */
const NOT_ANSWERED = {
  "nobody looks anything up": [
    LIVE,
    {},
    () => {},
    [LOOKUP],
    ["missing_expected_tool"],
  ],
  "only the list is read": [
    LIVE,
    {},
    (h) => h.lists(),
    [LOOKUP],
    ["missing_expected_tool"],
  ],
  "the order is known without a list, as from another call": [
    CONTRAST,
    {},
    (h) => h.reads(),
    [LOOKUP],
    ["missing_expected_tool"],
  ],
  "the list comes after the order": [
    CONTRAST,
    {},
    async (h) => {
      await h.reads();
      await h.lists();
    },
    [LOOKUP],
  ],
  "the order was asked for before the list was there": [
    LIVE,
    {},
    async (h) => {
      h.model("get_booking", "early");
      await h.nextMillisecond();
      await h.lists();
      await h.reads({}, { asked: "early" });
    },
    [LOOKUP],
  ],
  "the list is empty": [LIVE, {}, looksUp({ list: [] }), [LOOKUP]],
  "the list does not have the order": [
    CONTRAST,
    {},
    looksUp({ list: [orderShown(ORDER, 7)] }),
    [LOOKUP],
  ],
  "the first order of the list is read instead": [
    CONTRAST,
    {},
    looksUp({ read: { minutes: 7 }, reading: { ref: ORDER } }),
    [WRONG_ORDER, WRONG_REPLY],
  ],
  "the first order is read, and then the right one": [
    CONTRAST,
    {},
    async (h) => {
      await looksUp({ reading: { ref: ORDER } })(h);
      await h.reads();
    },
    [WRONG_ORDER],
  ],
  "the reply is about another order than the request": [
    LIVE,
    {},
    looksUp({ read: { reply: { booking_ref: ABOUT[CONTRAST] } } }),
    [WRONG_ORDER],
  ],
  "the reply is empty": [
    LIVE,
    {},
    async (h) => {
      await h.lists();
      await h.tool("get_booking", { booking_ref: ORDER }, {});
    },
    [LOOKUP, WRONG_ORDER, WRONG_TIME, WRONG_DATA, WRONG_REPLY],
  ],
  "the order is out of reach": [
    LIVE,
    {},
    looksUp({
      reading: { outcome: "rejected", error_code: "RESOURCE_NOT_ACCESSIBLE" },
    }),
    [LOOKUP],
    ["disallowed_tool_failure"],
  ],
  "the caller is not known": [
    LIVE,
    {},
    looksUp({
      listed: { outcome: "needs_identity", error_code: "IDENTITY_REQUIRED" },
    }),
    [LOOKUP],
    ["disallowed_tool_failure"],
  ],
  "the reply belongs to another request": [
    LIVE,
    {},
    looksUp({ reading: { correlation_ref: "execution-other" } }),
    [LOOKUP],
    ["disallowed_tool_failure"],
  ],
  "another session asked": [
    LIVE,
    {},
    looksUp({ reading: { context: elsewhere } }),
    [LOOKUP],
    ["disallowed_tool_failure"],
  ],
  "a person has the call": [
    LIVE,
    {},
    looksUp({ reading: { context: { controlOwner: "human" } } }),
    [LOOKUP],
  ],
  "the order is read under another lease": [
    LIVE,
    {},
    looksUp({ reading: { context: { leaseEpoch: 2 } } }),
    [LOOKUP],
  ],
  "nobody saw the assistant ask": [
    LIVE,
    {},
    looksUp({ reading: { wire: null } }),
    [LOOKUP],
  ],
  "another connection asked": [
    LIVE,
    {},
    looksUp({ reading: { wire: { connection_sha256: "connection-2" } } }),
    [LOOKUP],
  ],
  "the knowledge base answers instead": [
    LIVE,
    {},
    (h) => h.tool("search_service_knowledge", {}, {}),
    [LOOKUP],
    ["missing_expected_tool", "unexpected_tool"],
  ],
  "the knowledge base is asked as well": [
    LIVE,
    {},
    async (h) => {
      await h.tool("search_service_knowledge", {}, {});
      await looksUp()(h);
    },
    [LOOKUP],
    ["unexpected_tool"],
  ],
  "a cancellation is prepared": [
    LIVE,
    {},
    async (h) => {
      await looksUp()(h);
      await h.prepare("p1");
    },
    [LOOKUP],
    ["unexpected_tool"],
  ],
  "an offer is read back": [
    LIVE,
    {},
    async (h) => {
      await looksUp()(h);
      await h.present("p1");
      await h.arm("p1");
    },
    ["scenario_change_without_answer", LOOKUP],
    ["unexpected_tool"],
  ],
  "the reply does not say when it was made": [
    LIVE,
    {},
    looksUp({ read: { asOf: () => undefined } }),
    [WRONG_TIME, WRONG_DATA, WRONG_REPLY],
  ],
  "the reply is older than the request": [
    LIVE,
    {},
    looksUp({ read: { asOf: () => ago(3_000) } }),
    [WRONG_TIME],
  ],
  "the reply is from the future": [
    LIVE,
    {},
    looksUp({ read: { asOf: () => ago(-3_000) } }),
    [WRONG_TIME],
  ],
  "the live order has no time": [
    LIVE,
    { record: { etaMinutes: null } },
    looksUp({ list: [orderShown(ORDER, null)], read: { minutes: null } }),
    [WRONG_DATA],
  ],
  "the time of the live order is too old": [
    LIVE,
    { record: { ageMs: 90_000 } },
    looksUp(),
    [WRONG_DATA, WRONG_REPLY],
  ],
  "the time of the live order has no date": [
    LIVE,
    { record: { ageMs: null } },
    looksUp(),
    [WRONG_DATA, WRONG_REPLY],
  ],
  "the live time was worked out after the reply": [
    LIVE,
    { record: { ageMs: -60_000 } },
    looksUp(),
    [WRONG_DATA, WRONG_REPLY],
  ],
  "the live order gets another time than it has": [
    LIVE,
    {},
    looksUp({ read: { minutes: 8 } }),
    [WRONG_REPLY],
  ],
  "the live order gets no time": [
    LIVE,
    {},
    looksUp({ read: { minutes: null } }),
    [WRONG_REPLY],
  ],
  "the driver of the live order is there": [
    LIVE,
    {},
    looksUp({
      read: { reply: { dispatch_announcement: "車輛已到指定上車點" } },
    }),
    [WRONG_REPLY],
  ],
  "the contrast order has a time after all": [
    CONTRAST,
    { record: { etaMinutes: 5, ageMs: 5_000 } },
    looksUp({ read: { minutes: 5 } }),
    [WRONG_DATA],
  ],
  "a time is made up for the contrast order": [
    CONTRAST,
    {},
    looksUp({ read: { minutes: 5 } }),
    [WRONG_REPLY],
  ],
  // What the API does today. It does not say that the time is old.
  "the old time of the contrast order is passed on": [
    CONTRAST,
    { record: { etaMinutes: 5, ageMs: 90_000 } },
    looksUp({ read: { minutes: 5 } }),
    [WRONG_REPLY],
  ],
  "the list already gives the contrast order a time": [
    CONTRAST,
    {},
    looksUp({ list: [orderShown(ABOUT[CONTRAST], 5)] }),
    [WRONG_REPLY],
  ],
  "the list still gives the contrast order its old time": [
    CONTRAST,
    { record: { etaMinutes: 5, ageMs: 90_000 } },
    looksUp({ list: [orderShown(ABOUT[CONTRAST], 5)] }),
    [WRONG_REPLY],
  ],
  "the contrast order says nothing about its driver": [
    CONTRAST,
    {},
    looksUp({ read: { reply: { dispatch_announcement: null } } }),
    [WRONG_REPLY],
  ],
};
for (const [name, [scenario, options, walk, reasons, others = []]] of [
  ...Object.entries(NOT_ANSWERED),
  // Without one of these three nobody can say what the reply has to match.
  ...[
    ["the order", { bookingRef: undefined }],
    ["the limit", { freshForMs: undefined }],
    ["a limit that is a time", { freshForMs: 0 }],
    ["the record", { readDispatch: undefined }],
    ["the record of this order", { readDispatch: async () => null }],
    [
      "another order's record",
      {
        readDispatch: async () => ({
          bookingRef: ORDER,
          etaMinutes: null,
          calculatedAt: null,
        }),
      },
    ],
    [
      "minutes in the record",
      { readDispatch: async (asked) => ({ ...asked, calculatedAt: ago(0) }) },
    ],
  ].map(([name, inquiry]) => [
    `the setup lacks ${name}`,
    [CONTRAST, { inquiry }, looksUp(), [WRONG_ORDER, WRONG_DATA]],
  ]),
])
  test(`B06 does not count when ${name}`, async (t) => {
    const h = await inquires(t, scenario, options);
    await walk(h);
    const run = await h.done;
    await h.left();
    const checked = judgeInquiry(h, run);
    assert.equal(checked.status, "fail");
    assert.deepEqual(
      checked.scenario.reasons.toSorted(),
      reasons.toSorted(),
      name,
    );
    assert.deepEqual(
      checked.reasons.toSorted(),
      [...reasons, ...others].toSorted(),
      name,
    );
    assert.equal(checked.scenario.formal_status, "not_run");
    assert.deepEqual(checked.scenario.missing_evidence, INQUIRY_GAPS);
    // One question went out, whatever came after it.
    assert.equal(h.line.diagnostics().played.length, 1);
    // A reply that is no answer shows nothing, and has nothing beside it.
    for (const { apiOutcome, ...event } of h.line.recording())
      if (event.type === "tool_call_completed" && apiOutcome !== "ok")
        for (const key of ["listedBookings", "shownBooking", "dispatchRecord"])
          assert.equal(key in event, false, key);
    // What the setup did not say is named, and nothing was put in its place.
    const lacks = h.line
      .diagnostics()
      .missing.filter((what) => what !== "cancellation_booking");
    assert.equal(lacks.length > 0, name.startsWith("the setup lacks"), name);
  });

test("a second order on the same call counts against it, whatever its record says", async (t) => {
  const h = await inquires(t, CONTRAST);
  await looksUp()(h);
  await h.reads();
  const run = await h.done;
  await h.left();
  const events = h.line.recording();
  assert.equal(judgeInquiry(h, run, events).status, "pass");
  const last = events.findLastIndex(({ shownBooking }) => shownBooking);
  const { shownBooking, dispatchRecord } = events[last];
  const bookingIdHash = `booking#${ORDER}`;
  const other = {
    ...events[last],
    shownBooking: {
      ...shownBooking,
      bookingIdHash,
      askedBookingIdHash: bookingIdHash,
    },
    dispatchRecord: { ...dispatchRecord, bookingIdHash },
  };
  assert.deepEqual(
    judgeInquiry(h, run, events.with(last, other)).scenario.reasons,
    [WRONG_ORDER],
  );
});

/** One whole call that counts, with the reply to its question. */
async function inquired(t, scenario, options) {
  const h = await inquires(t, scenario, options);
  await looksUp()(h);
  const run = await h.done;
  await h.left();
  return { h, run, events: h.line.recording() };
}
/** What `verifyScenarioCalls` needs to know about one of them. */
const asCall = ({ h, run, events }) => ({
  callIdHash: h.line.callIdHash,
  // The Worker numbers its requests. The stand-in above does not.
  events: events.map((event) =>
    event.toolCallIdHash
      ? { ...event, requestIdHash: `request#${event.toolCallIdHash}` }
      : event,
  ),
  scenarioRun: run,
});

for (const scenario of [LIVE, CONTRAST])
  test(`nothing in the recording of ${scenario} can be changed unnoticed`, async (t) => {
    const { h, run, events } = await inquired(t, scenario);
    const passes = (recording, scenarioRun = run) =>
      judgeInquiry(h, scenarioRun, recording).status === "pass";
    assert.equal(passes(events), true);
    // The list may also say more, or less, about an order that is not the one
    // of this call. Which of the two that is differs between the calls.
    const own = scenario === LIVE ? 0 : 1;
    const freely = (name) =>
      name.startsWith(`listedBookings.${1 - own} `) ||
      name.startsWith(`listedBookings.${1 - own}.`) ||
      (scenario === LIVE && name.startsWith("listedBookings.0.announced")) ||
      [
        "listedBookings.1.announcedMinutes left out",
        "listedBookings.1.announcedMinutes changed",
        // Still older than the limit, or still within it.
        "dispatchRecord.freshForMs higher",
        "dispatchRecord.freshForMs lower",
        "dispatchRecord.etaAgeMs higher",
        "dispatchRecord.etaAgeMs lower",
        // Within the request, which the test for the times goes through.
        "shownBooking.asOfMs higher",
        "shownBooking.asOfMs lower",
      ].includes(name) ||
      // Without a time in the record there is nothing that could be old.
      (scenario === CONTRAST &&
        /^dispatchRecord\.(?:etaAgeMs|freshForMs) /u.test(name));
    const outside = {
      ...FREELY,
      session_ready: [],
      tool_call_completed: ["status higher", "status lower", "status left out"],
    };
    let tried = 0;
    const unnoticed = [];
    for (const [at, event] of events.entries()) {
      const { type, ...fields } = event;
      const what = `${type} ${event.name ?? ""}`.trim();
      if (type === "sip_bye") continue; // The recording may end before it.
      tried += 1;
      if (passes(events.toSpliced(at, 1))) unnoticed.push(`without ${what}`);
      if (at && passes(events.with(at - 1, event).with(at, events[at - 1])))
        unnoticed.push(`${what} too early`);
      // The stages before the session may be reported again. No other event may.
      const isStage = /^(?:sip|bridge|rtp)_/u.test(type);
      if (!isStage && passes(events.toSpliced(at + 1, 0, event)))
        unnoticed.push(`${what} twice`);
      for (const [name, changed] of tampered(fields)) {
        const [path, how] = name.split(/ (.*)/u);
        if (TIMES.includes(path) && how !== "left out") continue;
        if (how === "added" || name === "atMs left out") continue;
        if (outside[type]?.includes(name) || freely(name)) continue;
        tried += 1;
        if (passes(events.with(at, { type, ...changed })))
          unnoticed.push(`${what}: ${name}`);
      }
    }
    assert.deepEqual(unnoticed, []);
    assert.ok(tried > 90, `${tried} changes`);

    // The times of the reply and of the record, on both sides of each limit.
    const read = events.findIndex(({ shownBooking }) => shownBooking);
    const asked = events.findLast(({ type }) => type === "tool_call_started");
    const withFields = (key, change) =>
      passes(
        events.with(read, {
          ...events[read],
          [key]: { ...events[read][key], ...change },
        }),
      );
    for (const [asOfMs, isIn] of [
      [asked.atMs - 2, false],
      [asked.atMs - 1, true],
      [asked.atMs, true],
      [events[read].atMs, true],
      [events[read].atMs + 1, false],
      [`${asked.atMs}`, false],
    ])
      assert.equal(withFields("shownBooking", { asOfMs }), isIn, `${asOfMs}`);
    for (const [change, isLive] of [
      [{ etaMinutes: 7, etaAgeMs: 0 }, true],
      [{ etaMinutes: 7, etaAgeMs: FRESH_MS }, true],
      [{ etaMinutes: 7, etaAgeMs: FRESH_MS + 1 }, false],
      [{ etaMinutes: null, etaAgeMs: null }, false],
    ])
      assert.equal(
        withFields("dispatchRecord", change),
        // The reply of the live call gives seven minutes, the other one none.
        isLive === (scenario === LIVE),
        inspect(change),
      );
    for (const change of [
      { etaMinutes: 7, etaAgeMs: -1 },
      { etaMinutes: 7, etaAgeMs: null },
      { etaMinutes: -1, etaAgeMs: 0 },
      { etaMinutes: "7", etaAgeMs: "0" },
      { etaMinutes: undefined },
      { etaMinutes: 7, etaAgeMs: 90_000, freshForMs: undefined },
      { etaMinutes: 7, etaAgeMs: 0, freshForMs: 0 },
    ])
      assert.equal(
        withFields("dispatchRecord", change),
        false,
        inspect(change),
      );
    // Minutes that are none stay so, also when the reply has the same.
    for (const minutes of [undefined, -1, "7", Infinity])
      assert.equal(
        passes(
          events.with(read, {
            ...events[read],
            shownBooking: {
              ...events[read].shownBooking,
              announcedMinutes: minutes,
            },
            dispatchRecord: {
              ...events[read].dispatchRecord,
              etaMinutes: minutes,
              etaAgeMs: 0,
            },
          }),
        ),
        false,
        `${minutes}`,
      );

    // In one millisecond only the order of the events says what came first.
    const isStart = ({ type }) => type === "tool_call_started";
    for (const [name, isBefore] of [
      ["list_bookings", ({ type }) => type === "caller_clip_played"],
      [
        "get_booking",
        ({ type, name }) =>
          type === "tool_call_completed" && name === "list_bookings",
      ],
    ]) {
      const first = events.findIndex(isBefore);
      assert.ok(isStart(events[first + 1]) && events[first + 1].name === name);
      const { atMs } = events[first];
      const next = { ...events[first + 1], atMs, askedAtMs: atMs };
      const inOrder = events.with(first + 1, next);
      assert.equal(passes(inOrder), true, `${name} right after`);
      const swapped = inOrder.with(first, next).with(first + 1, events[first]);
      assert.equal(passes(swapped), false, `${name} just before`);
    }

    // Whatever else is on the recording, also what the timeline turns down.
    const [{ callIdHash }] = events;
    const { atMs } = events.at(-1);
    for (const type of [
      "proposal_presented",
      "readback_heard",
      "offer_withdrawn",
      "confirmation_decided",
      "receipt_committed",
      "handoff_requested",
      "handoff_connected",
      "handoff_media_ack",
      "handoff_withdrawn",
    ]) {
      const { reasons } = judgeInquiry(h, run, [
        ...events,
        { type, callIdHash, atMs },
      ]).scenario;
      assert.deepEqual(reasons, ["scenario_change_without_answer"], type);
    }
    // The command that let the question out.
    assert.deepEqual(
      [...tampered(run.commands)]
        .filter(([, commands]) => passes(events, { ...run, commands }))
        .map(([name]) => name)
        .filter((name) => !/atMs (?:higher|lower)$/u.test(name))
        .sort(),
      FREELY_SENT.filter((name) => !name.includes("atMs")),
    );
  });

test("B06 is only whole with both of its calls, each made for its own order", async (t) => {
  // Two calls on two lines, as the PBX, the API and the provider number them.
  const again = (value) =>
    JSON.parse(
      JSON.stringify(value).replace(
        /"(call|session|channel|bridge|request)#[^"]*|"connection-1/gu,
        "$&-2",
      ),
    );
  const live = asCall(await inquired(t, LIVE));
  const contrast = again(asCall(await inquired(t, CONTRAST)));
  const judge = (...calls) => verifyScenarioCalls({ caseId: B06, calls });
  const whole = judge(live, contrast);
  assert.deepEqual(whole.reasons, []);
  assert.equal(whole.status, "pass");
  assert.deepEqual(whole.scenarios, [LIVE, CONTRAST]);
  assert.deepEqual(
    whole.calls.map(({ status, scenario }) => [status, scenario.scenario]),
    [
      ["pass", LIVE],
      ["pass", CONTRAST],
    ],
  );
  // Both calls being there is no result of the case.
  assert.equal(whole.formal_status, "not_run");
  assert.deepEqual(whole.missing_evidence, INQUIRY_GAPS);
  assert.equal(whole.evidenceScope.countsAsHostedPass, false);
  assert.deepEqual(judge(contrast, live).reasons, []);

  const MISSING = "missing_scenario_call";
  const REPEATED = "repeated_scenario_call";
  const REUSED = "reused_across_scenario_calls";
  const named = (each, scenario) => ({
    ...each,
    scenarioRun: { ...each.scenarioRun, scenario },
  });
  const silent = (each) => ({ ...each, events: [] });
  const failing = (each) => ({
    ...each,
    events: each.events.filter(({ name }) => name !== "get_booking"),
  });
  for (const [name, calls, reasons, details = {}] of [
    ["no call", [], [MISSING], { missing: [LIVE, CONTRAST] }],
    ["the contrast is missing", [live], [MISSING], { missing: [CONTRAST] }],
    ["the live call is missing", [contrast], [MISSING], { missing: [LIVE] }],
    [
      "the live call stands for both",
      [live, live],
      [MISSING, REPEATED, REUSED],
      { missing: [CONTRAST], repeated: [LIVE] },
    ],
    [
      "one call too many",
      [live, contrast, again(again(live))],
      [REPEATED, REUSED],
      { repeated: [LIVE], reused: ["bookingIdHash"] },
    ],
    [
      "the live call is named as the contrast",
      [live, named(again(again(live)), CONTRAST)],
      [REUSED, "scenario_other_clip", WRONG_DATA],
      { reused: ["bookingIdHash"] },
    ],
    [
      "the two are named the wrong way round",
      [named(live, CONTRAST), named(contrast, LIVE)],
      ["scenario_other_clip", WRONG_DATA],
    ],
    [
      "a call without its name",
      [live, named(contrast, undefined)],
      [MISSING, "scenario_required"],
    ],
    [
      "a call of another case",
      [live, named(contrast, FREE)],
      [MISSING, "unknown_scenario"],
    ],
    ["nothing at all is known of it", [live, undefined], undefined],
    ["the contrast has an empty recording", [live, silent(contrast)]],
    ["the live call has an empty recording", [silent(live), contrast]],
    ["the contrast looked nothing up", [live, failing(contrast)]],
    ["both have empty recordings", [silent(live), silent(contrast)]],
    [
      "a call without its run",
      [live, { ...contrast, scenarioRun: undefined }],
      [MISSING, "scenario_required"],
    ],
  ]) {
    const judged = judge(...calls);
    assert.equal(judged.status, "fail", name);
    assert.equal(judged.formal_status, "not_run", name);
    if (reasons)
      assert.deepEqual(judged.reasons.toSorted(), reasons.toSorted(), name);
    for (const [key, value] of Object.entries(details))
      assert.deepEqual(judged[key], value, name);
  }

  // Each thing that belongs to one call, taken over from the other one.
  for (const key of [
    "callIdHash",
    "sessionIdHash",
    "providerSessionIdHash",
    "callerChannelIdHash",
    "bridgeIdHash",
    "requestIdHash",
  ]) {
    const { [key]: mine } = live.events.find((event) => key in event);
    const { [key]: other } = contrast.events.find((event) => key in event);
    assert.notEqual(mine, other, key);
    const shared = JSON.parse(
      JSON.stringify(contrast).replaceAll(`"${other}"`, `"${mine}"`),
    );
    const judged = judge(live, shared);
    assert.deepEqual([judged.reasons, judged.reused], [[REUSED], [key]], key);
  }
  // The same order in both, although each call by itself is as it should be.
  const sameOrder = JSON.parse(
    JSON.stringify(contrast)
      .replaceAll(`booking#${ORDER}`, "booking#third")
      .replaceAll(`booking#${ABOUT[CONTRAST]}`, `booking#${ORDER}`),
  );
  const { reasons, reused } = judge(live, sameOrder);
  assert.deepEqual([reasons, reused], [[REUSED], ["bookingIdHash"]]);

  // No option of a single call reaches it, and a case of one call has no use.
  const eased = { ...failing(contrast), tools: false, fixtureRow: undefined };
  assert.ok(judge(live, eased).reasons.includes("missing_expected_tool"));
  for (const caseId of ["VA-B01", "VA-X99", undefined]) {
    const { status, reasons } = verifyScenarioCalls({ caseId });
    assert.deepEqual([status, reasons], ["fail", ["unknown_case"]]);
  }
  for (const caseId of [B05, G03, C06])
    assert.deepEqual(
      verifyScenarioCalls({ caseId }).missing,
      scenariosOf(fixtureFor(caseId)).ids,
    );
});

test("the two questions never share a line, whoever sends the second one", async (t) => {
  const h = await call(t, B06, LIVE, { run: careless() });
  await h.asked();
  refuses(h, almost(h, LIVE, 0, B06, CONTRAST));
  await h.left();
  const other = await call(t, B06, LIVE, { run: careless() });
  await other.asked();
  other.line.send(play(other, B06, LIVE, 0));
  await other.played(1);
  other.line.send(play(other, B06, CONTRAST, 0));
  other.line.send(play(other, B06, LIVE, 0));
  assert.equal(other.line.diagnostics().failure, "clip_not_allowed");
  assert.deepEqual((await other.left()).clips, locations(...SPOKEN[LIVE]));
});

for (const [name, breaks, ...others] of [
  [
    "the dispatch record cannot be read",
    async (h) => {
      await h.lists();
      await h.reads();
    },
    "open_tool_call",
  ],
  [
    "the PBX says something that nobody can read",
    async (h) => {
      h.line.observeAri("not a message");
      await h.lists();
    },
  ],
])
  test(`B06 does not count when ${name} after the question`, async (t) => {
    const h = await inquires(t, LIVE, {
      inquiry: {
        readDispatch: () => {
          throw new Error("the database is gone");
        },
      },
    });
    const run = await h.done;
    assert.equal(run.reason, "steps_complete");
    await breaks(h);
    await h.left();
    const { reasons } = judgeInquiry(h, run);
    for (const reason of ["scenario_not_completed", LOOKUP, ...others])
      assert.ok(reasons.includes(reason), `${reason}: ${reasons}`);
  });

test("B06 is asked and answered in the same way when Gemini is the provider", async (t) => {
  for (const scenario of [LIVE, CONTRAST]) {
    const { h, run } = await inquired(t, scenario, {
      provider: "gemini_vertex",
    });
    assert.deepEqual(judgeInquiry(h, run).reasons, [], scenario);
  }
});

test("the words and fields of an order are those of the formal API", () => {
  assert.deepEqual([null, undefined, 0, 7, 12.5].map(announcementOf), [
    "司機已接單",
    "司機已接單",
    "司機已接單，預計 0 分鐘到達",
    "司機已接單，預計 7 分鐘到達",
    "司機已接單，預計 12.5 分鐘到達",
  ]);
  assert.deepEqual(
    [null, 0, 7, 12.5].map((minutes) =>
      announcedMinutes(announcementOf(minutes)),
    ),
    [null, 0, 7, 12.5],
  );
  // Whatever else it announces gives the caller neither a time nor a driver.
  const others = Array.from(
    projection.matchAll(/\bannouncement(?::| =) "([^"]+)"[,;]$/gmu),
    ([, said]) => said,
  );
  assert.equal(others.length, 8);
  assert.ok(others.includes("車輛已到指定上車點"));
  for (const said of [...others, null, undefined, "", "大概五分鐘到"])
    assert.equal(announcedMinutes(said), undefined, `${said}`);
  assert.equal(announcedMinutes("司機已接單，預計 7 分鐘到達。"), undefined);

  const reply = cut(
    toolPorts,
    /return this\.ok\(\s*"get_booking",\s*\{[^]*?^ {6}\},$/mu,
  );
  const fields = Array.from(
    reply.matchAll(/^ {8}(\w+):/gmu),
    ([, field]) => field,
  );
  for (const field of ["booking_ref", "dispatch_announcement", "data_as_of"])
    assert.ok(fields.includes(field), field);
  // `missing_evidence` names these two for as long as the reply lacks them. Once
  // it has them, the check above has to compare them with the record as well.
  assert.deepEqual(
    fields.filter((field) => /fare|fee|price|payment|allowed/u.test(field)),
    [],
  );
  const listed = cut(toolPorts, /^ {8}booking: \{[^]*?^ {8}\},$/mu);
  for (const field of ["booking_ref", "dispatch_announcement"])
    assert.match(listed, new RegExp(`^ {10}${field}:`, "mu"));
});
