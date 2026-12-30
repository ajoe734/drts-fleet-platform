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
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { inspect, isDeepStrictEqual } from "node:util";
import {
  callerLines,
  callerSegments,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { fixtureFor } from "../evidence/format.mjs";
import { createCallSource, createRunClock } from "./call-source.mjs";
import { executeCase } from "./execution.mjs";
import { formalReply } from "./formal-wire.mjs";
import {
  endedByReply,
  endedByRoute,
  endedByTool,
  scenariosOf,
} from "./scenario-segments.mjs";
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
    timeoutMs: LIMIT,
    signal: controller.signal,
    ...options.execution,
  };
  const done = (options.run ?? executeCase)(execution);
  done.catch(() => {}); // A test that expects this asserts it on `h.done`.

  /** `meanwhile` runs after the API got the request and before it replies. */
  const post = async (path, body, reply, meanwhile, method = "POST") => {
    const api = line.observeFetch(async () => {
      await meanwhile?.();
      return reply instanceof Response ? reply : formalReply(reply);
    });
    await api(
      `${LINE}/${path}`,
      body && { method, body: JSON.stringify(body) },
    );
  };
  const provider = (event_type, fields) =>
    line.observeProvider({ event_type, provider: "openai", ...fields });
  let requests = 0;
  let spoken = 0;
  // The API makes a new confirmation for each presentation. `opened` has the
  // latest one of each offer, and `armedAt` what the API armed it with.
  const opened = new Map();
  const armedAt = new Map();
  const newest = (ref) => opened.get(ref) ?? `confirmation-${ref}`;
  const h = {
    /** The lease under which the Worker asks, and the API answers. */
    lease: 1,
    /** Fields of the trusted context that the next requests get instead. */
    context: {},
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
    async tool(
      name,
      args,
      data,
      { wire = {}, between, context = {}, meanwhile, ...result } = {},
    ) {
      const id = `wire-${++requests}`;
      provider("arguments_complete", {
        call_id_sha256: sha256(id),
        tool_name: name,
        connection_sha256: "connection-1",
        ...wire,
      });
      // After the provider asked, and before the Worker sends its request.
      await between?.();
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
            sessionVersion: requests,
            providerResponseId: `response-${id}`,
            providerCallId: id,
            executionRef: `execution-${id}`,
            sourceUtteranceRefs: [`utterance-${id}`],
            inputEpoch: 1,
            lastProcessedInputSequence: requests,
            providerConnectionGeneration: 1,
            ...h.context,
            ...(typeof context === "function" ? context(id) : context),
          },
        },
        { tool: name, outcome: "ok", data, ...result },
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
        leaseEpoch: h.lease,
        conversationMode: "active",
        controlOwner: "ai",
        dialogState: "confirming",
        confirmationState: armedAt.has(newest(ref))
          ? "awaiting_answer"
          : "readback_playing",
        activeConfirmationId: newest(ref),
        ...change,
      },
    }),
    /** Reads that record, as the Worker does before each of its requests. */
    async sees(ref, change, meanwhile) {
      await h.session("", undefined, h.view(ref, change), meanwhile);
    },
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
    decide: (ref, decision, change = {}, extra = {}) =>
      h.tool(
        "respond_to_confirmation",
        { proposal_ref: ref, decision },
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
    // Whatever comes after the answer is not about its offer any more.
    await h.session("events", ZERO);
    await h.connect("connection-2");
    assert.deepEqual(h.line.diagnostics().quoteRefusals, []);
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
    await h.tool("list_bookings", {}, { bookings: [over] });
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
    for (const [path, body, reply] of [
      ["events", { eventType: "speech_start" }],
      ["events", { eventType: "dtmf", payload: { digit: "5" } }],
      ["events", { eventType: "dtmf.received", payload: { digit: "#" } }],
      ["input-resolutions", { resolution: "irrelevant" }],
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
    [],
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
    ["superseded"],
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
function almost(h, scenario, position) {
  const right = play(h, B05, scenario, position);
  const { media } = right;
  const { media: answer } = play(h, B05, FREE, 1);
  const other = play(h, B05, LATE, position).media ?? answer;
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
        ["turn_id", other.turn_id],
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
    "a session of another owner",
    tool("get_booking", {}, { errorCode: "VOICE_SESSION_NOT_OWNER" }),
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
    [{ conversationMode: "human_active" }, OFFER],
    [{ controlOwner: "human" }, OFFER],
    [{ dialogState: "closed" }, OFFER],
    [{ voiceSessionId: "voice-session-2" }, OFFER],
    [{ confirmationState: "invalidated" }, READBACK],
    [{ confirmationState: "consumed" }, READBACK],
    [{ confirmationState: undefined }, READBACK],
    [{ activeConfirmationId: "confirmation-2" }, READBACK],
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
    ].map(([what, ends]) => [
      `${what} that is ${status}`,
      ends,
      OFFER,
      "reply",
    ]);
  }),
  ...[
    ["succeeded", { status: "succeeded" }],
    ["committing", { status: "committing" }],
    ["not to be found", undefined, { outcome: "failed" }],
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
    OFFER,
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
test("what may end an offer keeps the answer back, from the request to the reply", async (t) => {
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
  /** Reads an offer back. Then only its answer is missing, if it is open. */
  const readBack = async () => {
    await h.present(last);
    await h.assistant(h.readbackText());
    await h.arm(last, ++h.generation);
    return h.line.source.currentPlayback(h.line.callIdHash).readbackHeard;
  };
  const prepare = async () => {
    last = `p${h.generation}`;
    await h.connect("connection-1");
    await h.prepare(last);
  };
  const offer = async () => {
    await prepare();
    return readBack();
  };
  for (const [name, ends, left, when] of ENDINGS) {
    const stops = () => refuses(h, [[name, play(h, B05, FREE, 1)]]);
    assert.equal(await offer(), true, name);
    await ends(h, async () => {
      if (when === undefined) stops();
      // The API may still end an offer that was made after the request. Only a
      // request that asks for nothing but an answer leaves it open meanwhile.
      const open = when !== undefined;
      assert.equal(await offer(), open, `${name}, before its reply`);
    });
    stops();
    assert.equal(await readBack(), left === READBACK, `${name}, once more`);
    // The same between the offer and its readback, and before it is armed.
    await prepare();
    await ends(h);
    assert.equal(await readBack(), left === READBACK, `${name}, in between`);
    await prepare();
    await h.present(last);
    await ends(h);
    await h.assistant(h.readbackText());
    await h.arm(last, ++h.generation, {}, null);
    refuses(h, [[`${name}, before the end`, play(h, B05, FREE, 1)]]);
  }
  assert.deepEqual((await h.left()).clips, locations(SPOKEN[FREE][0]));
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
  const early = ["scenario_change_without_answer"];
  assert.deepEqual(await judged(h), ["scenario_clip_not_played", ...early]);
  // Saying it afterwards does not make the decision the caller's.
  h.release();
  await h.played(2);
  assert.deepEqual(await judged(h), early);
  assert.deepEqual((await h.left()).clips, locations(...SPOKEN[FREE]));
});

const UNDONE = "scenario_cancellation_not_observed";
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
    [OTHER, RESULT, UNDONE],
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
    [UNDONE],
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
  ["the offer was turned down", (h) => h.decide("p1", "reject"), [UNDONE]],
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

/** Every way to change one field of this record, and where it is. */
function* tampered(record, at = []) {
  for (const [key, value] of Object.entries(record)) {
    const path = [...at, key].join(".");
    const rest = Object.entries(record).filter(([other]) => other !== key);
    yield [`${path} left out`, Object.fromEntries(rest)];
    if (value && typeof value === "object")
      for (const [name, inner] of tampered(value, [...at, key]))
        yield [name, { ...record, [key]: inner }];
    else if (typeof value === "number") {
      yield [`${path} higher`, { ...record, [key]: value + 1 }];
      yield [`${path} lower`, { ...record, [key]: value - 1 }];
    } else yield [`${path} changed`, { ...record, [key]: `${value}x` }];
  }
}
/**
 * What may differ in the recording of a good call, by event. Times may move as
 * long as the order stays. The others have nothing else to be compared with:
 * the number that a receipt or an utterance has, and which connection passed
 * the answer on, because Gemini opens one of its own for it.
 */
const TIMES = ["atMs", "sourceAtMs", "startedAtMs"];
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
const FREELY_PASSED_ON = {
  tool_call_started: [
    "providerSessionIdHash left out",
    "origin changed",
    "origin left out",
  ],
  tool_call_completed: ["providerSessionIdHash left out", "origin left out"],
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
    const freely = [
      ...(FREELY[event.type] ?? []),
      ...(event.name === "respond_to_confirmation"
        ? FREELY_PASSED_ON[event.type]
        : []),
    ];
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
      if (name === "atMs left out") continue; // The timeline refuses to run.
      if (passes(events.with(at, { type, ...changed }))) unnoticed.push(name);
    }
    assert.deepEqual(unnoticed.sort(), freely.sort(), what);
  }
  assert.ok(tried > 200, `${tried} changes`);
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
  const on = (type, atMs, fields) => ({ type, callIdHash, atMs, ...fields });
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
    // ---- the offer that was answered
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
    // A later version matters only if it came before the answer.
    [events(answer, ...presentsAnother(41, { proposalVersion: 2 }), answer)],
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
    // After the answer has begun it is not the caller's offer that changes.
    [after(offer, runs("request_handoff", 40))],
    // ---- the clips
    [events(answer), SILENT, EARLY],
    [events(question), SILENT, NO_FEE, EARLY, UNREAD, OTHER, RESULT, UNDONE],
    [{ ...events(answer), commands: good.commands.slice(0, 1) }, SILENT, EARLY],
    [events(answer, spoken(39, 45, media[1])), SILENT, EARLY],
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
      events(answer, asks({ atMs: 44, toolCallIdHash: "early" }), answer),
      EARLY,
    ],
    [events(answer, decided({ atMs: 44 }), answer), EARLY, AGAIN, UNDONE],
    [events(answer, receipt({ atMs: 44 }), answer), EARLY, AGAIN],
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
  const check = (events) =>
    verifyScenarioRun({
      caseId: G03,
      callIdHash,
      events,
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
