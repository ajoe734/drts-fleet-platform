import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderReadback } from "../provider/full-booking/media.mjs";
import { digestBytes } from "../evidence/format.mjs";
import {
  encodeWavPcm16,
  pcm16LeToUlaw,
  ulawToPcm16Le,
} from "../sip-to-llm-sim/audio-synth.mjs";
import { bookingMaterials } from "./booking-caller.mjs";

const root = new URL("../../../fixtures/voice-audio-e2e/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", root)));
const materials = await bookingMaterials(manifest);
const asset = (id) => materials.playbackAssets.find((a) => a.turn_id === id);
const auxRow = (branch) => materials.rows.find((r) => r.branch === branch);
const request = asset("utt_b01_01").transcoded;
const confirm = asset("utt_b01_02").transcoded;
const rejection = asset("utt_c12_01");
const approvedAux = [
  "pickup",
  "dropoff",
  "party",
  "timing",
  "repeat",
  "pardon",
  "unclear",
];
const unachievedAux = ["route", "correct"];
const refusedAux = ["entrance", "needs", "contact", "affirm"];
const pcmu = readFileSync(new URL(request.location, root));
const wav = encodeWavPcm16(ulawToPcm16Le(pcmu));

// This is a replay of synthetic events, including simulated ASR text.
// The real corpus is never augmented. No turn here proves spoken semantics.
const pickup = "示例市信義區松壽路20號";
const dropoff = "示例市南港區園區街3號";
const script =
  "即時叫車，上車 " +
  pickup +
  "，下車 " +
  dropoff +
  "，乘客 1 位，預估費率依跳表計費。請問正確嗎？";
const callId = "synthetic@compose";
const sessionId = "voice-private";
const dbCallId = "db-private";
const channel = "channel-private";

test("validated B01/C12 media, auxiliary responses, and missing branches keep their own sources", async (t) => {
  const { rows } = materials;
  assert.equal(rows.length, 16);
  assert.deepEqual(
    rows
      .filter((r) => r.origin === "original_case_turn" && r.media)
      .map((r) => [r.branch, r.media.turn_id]),
    [
      ["request", "utt_b01_01"],
      ["confirm", "utt_b01_02"],
      ...(rejection ? [["reject", "utt_c12_01"]] : []),
    ],
  );
  assert.deepEqual(
    rows
      .filter((r) => r.origin === "b01_auxiliary_response" && r.media)
      .map((r) => r.branch)
      .sort(),
    [...approvedAux].sort(),
  );
  assert.deepEqual(
    rows
      .filter((r) => r.origin === "b01_auxiliary_response" && !r.media)
      .map((r) => r.branch)
      .sort(),
    [...unachievedAux].sort(),
  );
  assert.deepEqual(
    rows
      .filter((r) => r.origin === "unsupported_branch")
      .map((r) => r.branch)
      .sort(),
    [...refusedAux].sort(),
  );
  for (const row of rows) {
    if (!row.media) {
      assert.equal(row.reason, "missing_branch_audio", row.branch);
      assert.ok(row.gap_detail, row.branch);
    } else {
      const matched = materials.playbackAssets.find(
        (a) =>
          a.utterance_id === row.media.utterance_id &&
          a.transcoded.sha256 === row.media.transcoded_sha256,
      );
      assert.ok(matched, row.branch);
      assert.equal(
        digestBytes(readFileSync(new URL(matched.original.location, root))),
        row.media.original_sha256,
      );
      assert.equal(
        digestBytes(readFileSync(new URL(matched.transcoded.location, root))),
        row.media.transcoded_sha256,
      );
    }
  }
  t.diagnostic(
    JSON.stringify(
      rows.map(({ media, ...r }) => ({
        ...r,
        sha256: media?.transcoded_sha256,
      })),
    ),
  );
  const bad = structuredClone(manifest);
  bad.utterances.find((a) => a.turn_id === "utt_b01_02").transcoded = request;
  await assert.rejects(bookingMaterials(bad));
});

function fixture(t, real = false) {
  const directory = mkdtempSync(join(tmpdir(), "booking-caller-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const frames = [
    { type: "calling", callId, atMs: 1 },
    { type: "answered", status: 200, atMs: 2 },
    { type: "rtp", direction: "pbx_to_ua_rtp", atMs: 3 },
  ];
  const slot = {
    voice_session_id: sessionId,
    call_id: dbCallId,
    control_owner: "ai",
    media_state: "active",
    dialog_state: "collecting",
    handoff_queued: false,
    session_version: 1,
    input_epoch: 1,
    confirmation_state: "absent",
  };
  const playback = {
    callId,
    sessionId,
    phase: "admitted",
    ready: true,
    busy: false,
    drained: true,
    interrupted: false,
    inputEpoch: 1,
  };
  const proposal = {
    proposalId: "private-proposal-id",
    voiceSessionId: sessionId,
    proposalRef: "private-proposal",
    intentId: "private-intent",
    operationRef: "private-operation",
    proposalVersion: 2,
    status: "awaiting_confirmation",
    effect: "create_booking",
    confirmationPurpose: "create_booking",
    expiresAt: new Date(Date.now() + 180000).toISOString(),
    authoritativeReadback: script,
    payload: {
      timing: { mode: "on_demand" },
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      productPreference: "ordinary_taxi",
      passengerInstructions: null,
      pickupLocation: {
        address: {
          address: pickup,
          normalizedAddress: pickup,
          placeId: "audio-pickup",
        },
      },
      dropoffLocation: {
        address: {
          address: dropoff,
          normalizedAddress: dropoff,
          placeId: "audio-dropoff",
        },
      },
    },
  };
  const pinned = {
    proposal,
    callId: dbCallId,
    playbackId: "private-playback",
    playbackSequence: 33,
    playbackGeneration: 2,
    armedAtInputEpoch: 2,
  };
  const abort = new AbortController();
  const state = {
    frames,
    slot,
    playback,
    pinned,
    proposal,
    abort,
    now: 10,
    answer: "confirm",
    heard: script,
    plays: [],
    pins: 0,
    exchanges: [],
  };
  const caller = materials.bind({
    directory,
    frames,
    callId,
    channel,
    sessionId,
    dbCallId,
    clock: { now: () => state.now },
    signal: abort.signal,
    ua: { play: (media) => state.plays.push(media) },
    currentPlayback: () => playback,
    observer: state,
    modules: {
      readSlot: async (run, fixture, c) => (c === channel ? slot : null),
      capturePresentation: async () => pinned,
    },
    readback: {
      beforeAnswer: async (c, armed) => {
        assert.equal(c, channel);
        assert.equal(armed.session, sessionId);
        state.pins++;
        await state.duringPin?.();
      },
    },
    intent: () => state.answer,
    simulateRecognition: real
      ? undefined
      : async (bytes) => {
          state.recognized = digestBytes(bytes);
          await state.duringRecognition?.();
          return state.heard;
        },
  });
  function receive(summary = true, audio = wav, playedSha = request.sha256) {
    const duration = (audio.length - 44) / 16;
    const id = slot.input_epoch++;
    const at = state.now;
    const path = join(directory, "heard-" + id + ".wav");
    writeFileSync(path, audio);
    const start = at + request.duration_ms + 100;
    const end = start + duration + 700;
    frames.push(
      {
        type: "played",
        startedAtMs: at + 1,
        atMs: start - 100,
        sha256: playedSha,
      },
      { type: "speech_started", id, atMs: start },
      {
        type: "speech_ended",
        id,
        atMs: end,
        audio: {
          path,
          duration_ms: duration,
          sha256: digestBytes(audio),
        },
      },
    );
    state.now = end + 50;
    Object.assign(playback, {
      phase: "completed",
      speechId: id,
      startedAtMs: start,
      atMs: end - 500,
      inputEpoch: slot.input_epoch,
      playbackGeneration: 2,
      audioSha256: digestBytes(audio),
    });
    if (!summary) return;
    const confirmation = "private-confirmation";
    Object.assign(slot, {
      dialog_state: "confirming",
      state: "awaiting_answer",
      confirmation_state: "awaiting_answer",
      confirmation_id: confirmation,
      active_confirmation_id: confirmation,
      armed_after_playback_seq: "33",
      playback_generation: 2,
      readback_playback_id: pinned.playbackId,
      proposal_id: proposal.proposalId,
      proposal_ref: proposal.proposalRef,
      intent_id: proposal.intentId,
      operation_ref: proposal.operationRef,
      proposal_current: true,
      proposal_status: proposal.status,
      effect: proposal.effect,
      timing: "on_demand",
      route_matches: true,
      decision: null,
      receipt_status: null,
      order_id: null,
    });
    Object.assign(playback, {
      presentedAtMs: start - 20,
      armedAtMs: end - 100,
      present: {
        confirmation_id: confirmation,
        readback_playback_id: pinned.playbackId,
        proposal_ref: proposal.proposalRef,
        proposal_version: proposal.proposalVersion,
        effect: proposal.effect,
        expires_at: proposal.expiresAt,
        authoritative_readback: proposal.authoritativeReadback,
      },
      ack: {
        kind: "confirmation_readback",
        session_id: sessionId,
        confirmation_id: confirmation,
        data: {
          armed: true,
          confirmationId: confirmation,
          playbackSequence: 33,
          playbackGeneration: 2,
        },
      },
    });
    state.exchanges.push(
      {
        kind: "tool_execution",
        session_id: sessionId,
        name: "present_confirmation",
        context: { voiceSessionId: sessionId },
        data: { outcome: "ok", data: playback.present },
      },
      playback.ack,
    );
  }
  return Object.assign(state, caller, { receive });
}

async function open(t, summary = true, real = false) {
  const s = fixture(t, real);
  const initial = await s.reply();
  assert.equal(initial.status, real ? "sent" : "would_play");
  assert.equal(initial.transcoded_sha256, request.sha256);
  s.receive(summary);
  return s;
}

test("UA play receives only the validated request after admission", async (t) => {
  const s = await open(t, true, true);
  assert.deepEqual(s.plays, [materials.rows[0].media]);
  s.frames.pop();
  assert.equal((await s.reply()).reason, "incomplete_playback");
  assert.equal(s.plays.length, 1);
});

test("offline ASR probe uses the returned PCMU, never the proposal script", async (t) => {
  const s = await open(t, true, true);
  const row = await s.reply();
  const available = existsSync("/opt/asr/bin/python");
  assert.equal(row.status, "blocked");
  assert.equal(
    row.pcmu_sha256,
    digestBytes(pcm16LeToUlaw(ulawToPcm16Le(pcmu))),
  );
  if (available) {
    assert.equal(row.reason, "readback_mismatch");
    assert.match(row.recognition_sha256, /^[a-f0-9]{64}$/);
  } else assert.equal(row.reason, "recognition_error");
  assert.equal(s.plays.length, 1);
  t.diagnostic(JSON.stringify(row));
});

test("synthetic complete summary selects exactly one confirm and never sends", async (t) => {
  const s = await open(t);
  s.heard =
    "即时叫车 上车 示例市信义区松寿路二十号 下车 示例市南港区园区街三号 乘客一位 预估费率依跳表计费 请问正确吗";
  const [row, duplicate] = await Promise.all([s.reply(), s.reply()]);
  assert.equal(duplicate.reason, "busy");
  assert.equal(row.status, "would_play");
  assert.equal(row.transcoded_sha256, confirm.sha256);
  assert.equal(row.recognition_sha256, digestBytes(s.heard));
  assert.equal(row.pcmu_sha256, s.recognized);
  assert.equal(row.script_sha256, digestBytes(script));
  assert.equal(row.event_ref, "evt_b01_rb");
  assert.equal(s.pins, 1);
  assert.equal((await s.reply()).reason, "stopped");
  assert.deepEqual(s.plays, []);
  assert.doesNotMatch(
    JSON.stringify(s.evidence()),
    /private|@compose|松壽|即时|heard-|\.wav/,
  );
  t.diagnostic(JSON.stringify(s.evidence()));
});

for (const [label, question, branch] of [
  ["party", "請問幾位乘客", "party"],
  ["dropoff", "要去哪裡", "dropoff"],
  ["timing", "您要現在出發嗎", "timing"],
  ["pickup", "請問從哪上車", "pickup"],
  ["route", "從哪出發要去哪裡", "route"],
  ["entrance", "在哪個入口上車", "entrance"],
  ["needs (special needs)", "有特殊需求嗎", "needs"],
  ["needs (luggage)", "請問有行李嗎", "needs"],
  ["contact", "您的聯絡電話", "contact"],
  ["correct", "中山路上車對嗎", "correct"],
  ["repeat", "請確認", "repeat"],
  ["pardon", "請問天氣如何", "pardon"],
])
  test(
    "synthetic first follow-up routes to " +
      label +
      " using only approved audio or missing_branch_audio",
    async (t) => {
      const s = await open(t, false);
      s.heard = question;
      const row = await s.reply();
      assert.equal(row.branch, branch);
      assert.equal(
        row.turn_id,
        branch === "correct" ? "utt_b01_02" : "utt_b01_01",
      );
      if (approvedAux.includes(branch)) {
        const expected = auxRow(branch);
        assert.equal(row.status, "would_play");
        assert.equal(row.origin, "b01_auxiliary_response");
        assert.equal(row.transcoded_sha256, expected.media.transcoded_sha256);
        assert.equal(row.text_sha256, expected.text_sha256);
        assert.notEqual(row.transcoded_sha256, request.sha256);
        assert.notEqual(row.transcoded_sha256, confirm.sha256);
        assert.doesNotMatch(
          JSON.stringify(s.evidence()),
          /private|@compose|松壽|南港|heard-|\.wav/,
        );
      } else {
        assert.equal(row.status, "blocked");
        assert.equal(row.reason, "missing_branch_audio");
        assert.equal(row.transcoded_sha256, undefined);
        assert.equal((await s.reply()).reason, "stopped");
      }
    },
  );

test("only an explicit full repeat replays the request within the B01 branch limits", async (t) => {
  const s = await open(t, false);
  s.heard = "請再說一次";
  for (let i = 0; i < 2; i++) {
    const r = await s.reply();
    assert.equal(r.branch, "pardon");
    assert.equal(r.transcoded_sha256, auxRow("pardon").media.transcoded_sha256);
    assert.equal(s.pins, 0);
    s.receive(false, wav, r.transcoded_sha256);
  }
  assert.equal((await s.reply()).reason, "branch_limit");

  const partial = await open(t, false);
  partial.heard = "請再說一次上車地點";
  const pickupReply = await partial.reply();
  assert.equal(pickupReply.branch, "pickup");
  assert.equal(pickupReply.origin, "b01_auxiliary_response");
  assert.equal(
    pickupReply.transcoded_sha256,
    auxRow("pickup").media.transcoded_sha256,
  );
  assert.notEqual(pickupReply.transcoded_sha256, request.sha256);

  const generic = await open(t, false);
  generic.heard = "請問需要什麼服務";
  const pardonReply = await generic.reply();
  assert.equal(pardonReply.branch, "pardon");
  assert.equal(
    pardonReply.transcoded_sha256,
    auxRow("pardon").media.transcoded_sha256,
  );
  assert.notEqual(pardonReply.transcoded_sha256, request.sha256);

  // Explicit full-request repeat right after open replays up to the 2-replay limit.
  const explicitOpen = await open(t, false);
  explicitOpen.heard = "請再說一次完整需求";
  for (let i = 0; i < 2; i++) {
    const r = await explicitOpen.reply();
    assert.equal(r.branch, "request");
    assert.equal(r.origin, "original_case_turn");
    assert.equal(r.transcoded_sha256, request.sha256);
    explicitOpen.receive(false, wav, r.transcoded_sha256);
  }
  assert.equal((await explicitOpen.reply()).reason, "branch_limit");

  // Bare repeat after a follow-up turn must NOT replay the full request.
  for (const [label, q1] of [
    ["party", "請問幾位乘客"],
    ["dropoff", "要去哪裡"],
  ]) {
    const afterFollowup = await open(t, false);
    afterFollowup.heard = q1;
    const first = await afterFollowup.reply();
    assert.equal(first.branch, label);
    afterFollowup.receive(false, wav, first.transcoded_sha256);
    afterFollowup.heard = "請再說一次";
    const second = await afterFollowup.reply();
    assert.equal(second.branch, "pardon", label);
    assert.equal(second.status, "would_play", label);
    assert.equal(
      second.transcoded_sha256,
      auxRow("pardon").media.transcoded_sha256,
      label,
    );
    assert.notEqual(second.transcoded_sha256, request.sha256, label);
  }

  // Explicit full-request repeat after a follow-up replays request up to branch_limit.
  const explicitAfterParty = await open(t, false);
  explicitAfterParty.heard = "請問幾位乘客";
  const partyReply = await explicitAfterParty.reply();
  assert.equal(partyReply.branch, "party");
  explicitAfterParty.receive(false, wav, partyReply.transcoded_sha256);
  explicitAfterParty.heard = "請再說一次完整需求";
  for (let i = 0; i < 2; i++) {
    const r = await explicitAfterParty.reply();
    assert.equal(r.branch, "request");
    assert.equal(r.origin, "original_case_turn");
    assert.equal(r.transcoded_sha256, request.sha256);
    explicitAfterParty.receive(false, wav, r.transcoded_sha256);
  }
  assert.equal((await explicitAfterParty.reply()).reason, "branch_limit");
});

for (const [label, question, branch] of [
  ["door pickup (trad)", "請問要在哪個門上車", "entrance"],
  ["door pickup (simp)", "请问要在哪个门上车", "entrance"],
  ["pickup time (trad)", "請問要幾點上車", "timing"],
  ["pickup time (simp)", "请问要几点上车", "timing"],
  ["vehicle type (trad)", "請問您要什麼車型", "needs"],
  ["vehicle type (simp)", "请问您要什么车型", "needs"],
  ["multi-slot time+pickup", "請問幾點在哪裡上車", "pardon"],
  ["arrival dropoff time", "請問要幾點下車", "pardon"],
  ["pickup location positive", "請問在哪裡上車", "pickup"],
  ["pickup address positive", "請問上車地址", "pickup"],
  ["dropoff destination positive", "請問目的地是哪裡", "dropoff"],
  ["party count positive", "請問有幾個人", "party"],
  ["timing departure positive", "請問幾點出發", "timing"],
  ["which-one door pickup (trad)", "請問要在哪一個門上車", "entrance"],
  ["which-one door pickup (simp)", "请问要在哪一个门上车", "entrance"],
  ["house number pickup (not door)", "請問要在哪一個門牌上車", "pickup"],
  ["pickup street number (not door)", "請問上車的門牌幾號", "pickup"],
  ["contact person (trad)", "請問現在的聯絡人是誰", "contact"],
  ["contact person (simp)", "请问现在的联络人是谁", "contact"],
  ["pickup with dao-nali-jie", "請問要到哪裡接您", "pickup"],
  ["dropoff with dao-nali-xiache", "請問到哪裡下車", "dropoff"],
  ["route from-where-to-where", "您從哪裡出發到哪裡", "route"],
  ["arrival time to Nangang (trad)", "您希望幾點到南港", "pardon"],
  ["arrival time to Nangang (simp)", "您希望几点到南港", "pardon"],
  ["arrival time dida Nangang (trad)", "您希望幾點抵達南港", "pardon"],
  ["arrival time dida Nangang (simp)", "您希望几点抵达南港", "pardon"],
  ["bare now service inquiry (trad)", "請問您現在需要什麼服務", "pardon"],
  ["bare now service inquiry (simp)", "请问您现在需要什么服务", "pardon"],
  ["bare now with pickup location", "請問您現在在哪裡上車", "pickup"],
  ["bare now with dropoff location", "請問您現在到哪裡下車", "dropoff"],
  ["departure time for Nangang", "請問幾點出發到南港", "timing"],
  ["taxi type (simp)", "请问需要计程车类型吗", "needs"],
  ["tax id (simp)", "请问需要统编吗", "needs"],
  ["joint pickup-dropoff location (trad)", "請問您的上下車地點", "route"],
  ["joint pickup-dropoff address (simp)", "请问您的上下车地址", "route"],
  ["reconfirm joint pickup-dropoff", "請重新確認上下車地點", "route"],
  ["joint pickup-dropoff endpoints", "請問您的上車地點和下車地點", "route"],
  ["arrival deadline before Nangang (trad)", "您希望幾點前到南港", "pardon"],
  ["arrival deadline before Nangang (simp)", "您希望几点前到南港", "pardon"],
  ["travel duration to Nangang", "到南港要多久", "pardon"],
  ["travel duration minutes (simp)", "到南港要几分钟", "pardon"],
  ["car door pickup (trad)", "請問您要在哪個車門上車", "entrance"],
  ["car door pickup (simp)", "请问您要在哪个车门上车", "entrance"],
  ["child count subgroup (trad)", "請問您有幾位小孩", "pardon"],
  ["child count subgroup (simp)", "请问您有几位儿童", "pardon"],
  ["departure deadline positive", "請問您希望幾點前出發", "timing"],
  ["pickup deadline positive", "請問您幾點前上車", "timing"],
])
  test(
    "B01 question classifier routes " + label + " without substitute audio",
    async (t) => {
      const s = await open(t, false);
      s.heard = question;
      const row = await s.reply();
      assert.equal(row.branch, branch, question);
      if (approvedAux.includes(branch)) {
        const expected = auxRow(branch);
        assert.equal(row.status, "would_play", question);
        assert.equal(row.origin, "b01_auxiliary_response", question);
        assert.equal(
          row.transcoded_sha256,
          expected.media.transcoded_sha256,
          question,
        );
      } else {
        assert.equal(row.status, "blocked", question);
        assert.equal(row.reason, "missing_branch_audio", question);
        assert.equal(row.transcoded_sha256, undefined, question);
      }
    },
  );

test("affirm, negation, clarification, address change, and reservation never trigger confirmation", async (t) => {
  // Pre-readback bare affirm stays refused with missing_branch_audio.
  const s = await open(t, false);
  s.heard = "請問幾位乘客";
  const first = await s.reply();
  assert.equal(first.branch, "party");
  s.receive(false, wav, first.transcoded_sha256);
  s.heard = "一位乘客對嗎";
  const affirmed = await s.reply();
  assert.equal(affirmed.branch, "affirm");
  assert.equal(affirmed.origin, "unsupported_branch");
  assert.equal(affirmed.status, "blocked");
  assert.equal(affirmed.reason, "missing_branch_audio");
  assert.equal(affirmed.transcoded_sha256, undefined);

  // Negation, change, wrong count, reservation, and R06 route to correct (blocked), never affirm/confirm.
  for (const prompt of [
    "改成忠孝東路100號對嗎",
    "不要去南港對嗎",
    "兩位乘客對嗎",
    "幫您預約明天早上九點對嗎",
    "要去松山機場對嗎",
    "不是一位乘客對嗎",
  ]) {
    const c = await open(t, false);
    c.heard = "請問幾位乘客";
    const p = await c.reply();
    c.receive(false, wav, p.transcoded_sha256);
    c.heard = prompt;
    const row = await c.reply();
    assert.equal(row.branch, "correct", prompt);
    assert.equal(row.reason, "missing_branch_audio", prompt);
    assert.equal(row.transcoded_sha256, undefined, prompt);
  }

  // Unclear clarification routes to pardon (not affirm/confirm).
  const u = await open(t, false);
  u.heard = "請問幾位乘客";
  const up = await u.reply();
  u.receive(false, wav, up.transcoded_sha256);
  u.heard = "不太清楚，請說明您要幾位對嗎";
  const ur = await u.reply();
  assert.equal(ur.branch, "pardon");
  assert.equal(ur.transcoded_sha256, auxRow("pardon").media.transcoded_sha256);
  assert.notEqual(ur.transcoded_sha256, confirm.sha256);
});

test("multi-turn verification separates contradictory values, negation, open clarification, and consistent affirm", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    ["請問上車地址", "上車地址是松壽路二十一號對嗎", "correct"],
    ["請問上車地址", "上車地址是松壽路二十三號對嗎", "correct"],
    ["請問上車地址", "上車地址是松壽路20號對嗎", "affirm"],
    ["請問目的地", "目的地是南港軟體園區一期對嗎", "correct"],
    ["請問目的地", "目的地不在南港對嗎", "correct"],
    ["請問目的地", "目的地是南港軟體園區二期對嗎", "affirm"],
    ["請問目的地", "目的地是園區街十三號對嗎", "correct"],
    ["請問幾位乘客", "請確認乘客人數是幾位", "pardon"],
    ["請問幾位乘客", "我不太清楚，請確認乘客人數", "pardon"],
    ["請問幾位乘客", "請確認乘客人數", "pardon"],
    ["請問幾位乘客", "一位乘客對嗎", "affirm"],
    ["請問幾位乘客", "兩位乘客對嗎", "correct"],
  ]) {
    const s = await open(t, false);
    s.heard = firstQuestion;
    const prev = await s.reply();
    assert.equal(prev.status, "would_play", firstQuestion);
    s.receive(false, wav, prev.transcoded_sha256);
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("place-action swapped stops, wrong landmarks, choice prompts, and unclear confirmations never play opposite fields or affirm", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact 16-case Codex2 §0.7 probe on d8873d0472
    ["", "您要在南港軟體園區二期上車對嗎", "correct"],
    ["", "您要在松壽路二十號下車對嗎", "correct"],
    ["請問目的地", "您要在南港軟體園區二期上車對嗎", "correct"],
    ["請問上車地址", "您要在松壽路二十號下車對嗎", "correct"],
    ["請問目的地", "請確認，目的地是南港公園對嗎", "correct"],
    ["請問幾點出發", "請確認您要現在出發還是預約", "pardon"],
    ["請問幾位乘客", "我沒聽懂，請確認是一位乘客對嗎", "pardon"],
    ["請問上車地址", "請確認上車地點是松壽路二十號還是其他地方", "pardon"],
    ["請問目的地", "請確認，您要在南港軟體園區二期下車對嗎", "affirm"],
    ["請問上車地址", "您要在松壽路二十號上車對嗎", "affirm"],
    ["請問幾點出發", "請確認您要現在出發對嗎", "affirm"],
    ["請問幾位乘客", "請確認是一位乘客對嗎", "affirm"],
    ["", "上車地點是南港軟體園區二期對嗎", "correct"],
    ["", "下車地點是松壽路二十號對嗎", "correct"],
    ["", "請問您要現在出發還是預約", "timing"],
    ["", "您好，請問您今天想從哪裡出發？", "pickup"],
    // Simplified-character equivalents
    ["", "您要在南港软件园区二期上车对吗", "correct"],
    ["", "您要在松寿路二十号下车对吗", "correct"],
    ["請問目的地", "请确认，目的地是南港公园对吗", "correct"],
    ["請問幾位乘客", "我没听懂，请确认是一位乘客对吗", "pardon"],
    ["請問幾點出發", "请确认您要现在出发还是预约", "pardon"],
    ["請問上車地址", "请确认上车地点是松寿路二十号还是其他地方", "pardon"],
    // Action-before-place and preposition variants
    ["", "上車的地點是南港軟體園區二期對嗎", "correct"],
    ["", "下車的地點是松壽路二十號對嗎", "correct"],
    ["", "您要去松壽路二十號對嗎", "correct"],
    ["", "在南港軟體園區二期上車，松壽路二十號下車對嗎", "correct"],
    // Direction-consistent positives
    ["", "在松壽路二十號上車，南港軟體園區二期下車對嗎", "route"],
    ["請問上車地址", "到松壽路二十號接您對嗎", "affirm"],
    // Vague or modified location multi-turn confirmation and negation-like unclear hearing
    ["請問目的地", "請確認，目的地是南港對嗎", "pardon"],
    ["請問上車地址", "請確認上車地址是松壽路20號對面對嗎", "pardon"],
    ["請問幾位乘客", "我沒有聽懂，請確認是一位乘客對嗎", "pardon"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("stop-point roles, joint route clause pairing, general negation/edit contradictions, and whole-sentence affirm guards", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact 38-case Codex2 §0.7 probe on 7330670932
    ["", "上車點是南港軟體園區二期對嗎", "correct"],
    ["", "下車點是松壽路二十號對嗎", "correct"],
    ["請問目的地", "上車點是南港軟體園區二期對嗎", "correct"],
    ["請問上車地址", "下車點是松壽路二十號對嗎", "correct"],
    ["", "請問您的上車點", "pickup"],
    ["", "請問您的下車點", "dropoff"],
    ["", "上車地點是松壽路二十號，下車地點是南港軟體園區二期，對嗎", "route"],
    ["", "上車松壽路20號，下車園區街3號，對嗎", "route"],
    [
      "",
      "上車示例市信義區松壽路20號，下車示例市南港區園區街3號，對嗎",
      "route",
    ],
    ["", "下車地點是南港軟體園區二期，上車地點是松壽路二十號，對嗎", "route"],
    ["請問幾位乘客", "請確認乘客不只一位，對嗎", "correct"],
    ["請問幾點出發", "您不想現在出發，對嗎", "correct"],
    ["請問目的地", "您不想去南港軟體園區二期，對嗎", "correct"],
    ["請問上車地址", "您不想在松壽路二十號上車，對嗎", "correct"],
    ["請問上車地址", "您要在松壽路二十號的對面上車，對嗎", "pardon"],
    ["請問目的地", "您要在南港軟體園區二期的對面下車，對嗎", "pardon"],
    ["請問上車地址", "請確認，松壽路二十號是您要改掉的上車地址嗎", "correct"],
    ["", "請確認乘客不只一位，對嗎", "correct"],
    ["", "您不想現在出發，對嗎", "correct"],
    ["", "您不想去南港軟體園區二期，對嗎", "correct"],
    ["", "您不想在松壽路二十號上車，對嗎", "correct"],
    ["", "上車點是松壽路二十號對嗎", "pickup"],
    ["", "下車點是南港軟體園區二期對嗎", "dropoff"],
    ["", "請問您的上下車點", "route"],
    ["", "上車地點是南港軟體園區二期對嗎", "correct"],
    ["", "下車地點是松壽路二十號對嗎", "correct"],
    ["", "上車地點是南港軟體園區二期，下車地點是松壽路二十號，對嗎", "correct"],
    ["", "在松壽路二十號上車，南港軟體園區二期下車對嗎", "route"],
    ["", "您要在南港軟體園區二期上車對嗎", "correct"],
    ["", "您要在松壽路二十號下車對嗎", "correct"],
    ["請問幾位乘客", "請確認，只有一位乘客，對嗎", "affirm"],
    ["請問幾點出發", "您想現在出發，對嗎", "affirm"],
    ["請問目的地", "您想去南港軟體園區二期，對嗎", "affirm"],
    ["請問上車地址", "您想在松壽路二十號上車，對嗎", "affirm"],
    ["請問幾位乘客", "請確認乘客人數是幾位", "pardon"],
    ["請問目的地", "您不要去南港軟體園區二期，對嗎", "correct"],
    ["請問上車地址", "您要在松壽路二十號對面上車，對嗎", "pardon"],
    ["請問上車地址", "上車地點改成松壽路二十號，對嗎", "correct"],
    // Unpunctuated joint route positives and swaps
    ["", "上車松壽路20號下車園區街3號對嗎", "route"],
    ["", "上車地點是松壽路二十號下車地點是南港軟體園區二期對嗎", "route"],
    ["", "在松壽路二十號上車南港軟體園區二期下車對嗎", "route"],
    ["", "上車南港軟體園區二期下車松壽路20號對嗎", "correct"],
    ["", "在南港軟體園區二期上車松壽路二十號下車對嗎", "correct"],
    // Inverted equative swaps and positive
    ["", "松壽路二十號是您的下車點嗎", "correct"],
    ["", "南港軟體園區二期是您的上車點嗎", "correct"],
    ["請問上車地址", "請確認，松壽路二十號是您的上車地址嗎", "affirm"],
    // Simplified Chinese equivalents
    ["", "上车点是南港软件园区二期对吗", "correct"],
    ["", "下车点是松寿路二十号对吗", "correct"],
    ["請問幾位乘客", "请确认乘客不只一位，对吗", "correct"],
    ["請問幾點出發", "您不想现在出发，对吗", "correct"],
    ["請問上車地址", "您要在松寿路二十号的对面上车，对吗", "pardon"],
    ["請問上車地址", "请确认，松寿路二十号是您要改掉的上车地址吗", "correct"],
    // Whole-sentence affirm rejection of unverified modifiers/hedges
    ["請問上車地址", "請確認，您要在松壽路二十號斜對面上車對嗎", "pardon"],
    ["請問幾位乘客", "請確認，大概是一位乘客對嗎", "pardon"],
    ["", "您要在松壽路二十號的對面上車，對嗎", "pardon"],
    // Quantifier/negation contradictions and A-not-A positive
    ["", "超過一位乘客對嗎", "correct"],
    ["", "乘客一位以上對嗎", "correct"],
    ["", "您沒打算現在出發對嗎", "correct"],
    ["", "請確認您是不是不要去南港對嗎", "correct"],
    ["請問幾位乘客", "請確認是不是只有一位乘客", "affirm"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("unpunctuated confirmation tags, example-prefix stops, boarding verbs, and A-not-A stop roles never play opposite fields", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact 22-case Codex2 §0.7 probe on 966a8b39e4
    ["", "您要在南港軟體園區二期上車是嗎", "correct"],
    ["", "您要在松壽路二十號下車是嗎", "correct"],
    ["", "您要在南港軟體園區二期上車是不是", "correct"],
    ["", "您要在松壽路二十號下車是不是", "correct"],
    ["", "您 要 在 南港 软件 园区 二 期 上车 是 吗", "correct"],
    ["", "您 要 在 松 寿 路 二 十 号 下车 是 吗", "correct"],
    ["", "請問您要去示例信義區松壽路20號嗎", "correct"],
    ["", "請問您要在示例南港軟體園區二期搭車嗎", "correct"],
    ["", "您要在南港軟體園區二期上車，是嗎", "correct"],
    ["", "您要在松壽路二十號下車，是嗎", "correct"],
    ["", "您要在南港軟體園區二期上車對嗎", "correct"],
    ["", "您要在松壽路二十號下車對嗎", "correct"],
    ["", "請問您要去信義區松壽路20號嗎", "correct"],
    ["", "請問您要在示例南港軟體園區二期上車嗎", "correct"],
    ["", "您要在松壽路二十號上車是嗎", "pickup"],
    ["", "您要在南港軟體園區二期下車是嗎", "dropoff"],
    ["", "上車地點是松壽路二十號下車地點是南港軟體園區二期是嗎", "route"],
    ["", "上車松壽路20號下車園區街3號對嗎", "route"],
    ["請問上車地址", "您要在松壽路二十號上車是嗎", "affirm"],
    ["請問目的地", "您要在南港軟體園區二期下車是嗎", "affirm"],
    ["請問上車地址", "您要在松壽路二十號下車是嗎", "correct"],
    ["請問目的地", "您要在南港軟體園區二期上車是嗎", "correct"],
    // A-not-A pre-role & inverted-equative swaps
    ["", "上車是不是在南港軟體園區二期", "correct"],
    ["", "下車是不是在松壽路二十號", "correct"],
    ["", "目的地是不是松壽路二十號", "correct"],
    ["", "南港軟體園區二期是不是您的上車點", "correct"],
    ["", "松壽路二十號是不是您的下車點", "correct"],
    ["", "您要在南港軟體園區二期上車是否正確", "correct"],
    // Boarding verb swaps & positives
    ["", "請問您要在示例南港軟體園區二期坐車嗎", "correct"],
    ["", "請問您要在示例南港軟體園區二期乘車嗎", "correct"],
    ["", "搭車在南港軟體園區二期對嗎", "correct"],
    ["", "您要搭車在南港軟體園區二期下車對嗎", "dropoff"],
    ["", "請問您要到哪裡搭車", "pickup"],
    ["", "請問您要在哪裡搭車", "pickup"],
    ["", "請問您要在示例信義區松壽路20號搭車是嗎", "pickup"],
    // Unpunctuated 上車在...下車 and 上車在...下車在... positive & swapped pairs
    ["", "在松壽路二十號上車在南港軟體園區二期下車是嗎", "route"],
    ["", "上車在松壽路二十號下車在南港軟體園區二期是嗎", "route"],
    ["", "在南港軟體園區二期上車在松壽路二十號下車是嗎", "correct"],
    ["", "上車在南港軟體園區二期下車在松壽路二十號是嗎", "correct"],
    // Example-prefix & A-not-A multi-turn affirm positives
    ["請問上車地址", "您要在示例信義區松壽路20號上車是嗎", "affirm"],
    ["請問上車地址", "您要在示例信義區松壽路20號搭車是嗎", "affirm"],
    ["請問目的地", "您要在示例南港軟體園區二期下車是不是", "affirm"],
    ["請問上車地址", "上車地點是不是在松壽路20號", "affirm"],
    // Open next-field ask after stated pickup asks only dropoff
    ["", "上車松壽路20號下車地點是哪裡", "dropoff"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("role-constrained stop selection, presence-only prompts, and 幾點鐘 arrival asks never substitute opposite fields or affirm", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact 24-case Codex2 §0.7 probe on 931d330f44
    ["", "請問上車要在南港軟體園區二期對嗎", "correct"],
    ["", "請問下車要在松壽路二十號對嗎", "correct"],
    ["", "請問上車的地方是南港軟體園區二期嗎", "correct"],
    ["", "請問下車的地方是松壽路二十號嗎", "correct"],
    ["", "您現在在南港軟體園區二期對嗎", "pardon"],
    ["", "您在示例南港軟體園區二期對嗎", "pardon"],
    ["請問目的地", "您在示例南港軟體園區二期對嗎", "pardon"],
    ["請問目的地", "您是不是在南港軟體園區二期", "pardon"],
    ["", "請問您希望幾點鐘到南港", "pardon"],
    ["", "请问您希望几点钟到南港", "pardon"],
    ["", "請問上車要在松壽路二十號對嗎", "pickup"],
    ["", "請問下車要在南港軟體園區二期對嗎", "dropoff"],
    ["", "請問上車的地方是松壽路二十號嗎", "pickup"],
    ["", "請問下車的地方是南港軟體園區二期嗎", "dropoff"],
    ["", "請問上車是在南港軟體園區二期對嗎", "correct"],
    ["", "請問下車是在松壽路二十號對嗎", "correct"],
    ["", "您要去示例南港軟體園區二期對嗎", "dropoff"],
    ["請問目的地", "您要去示例南港軟體園區二期對嗎", "affirm"],
    ["請問目的地", "您是不是在南港軟體園區二期下車", "affirm"],
    ["請問目的地", "您現在在南港軟體園區二期對嗎", "pardon"],
    ["", "請問您希望幾點到南港", "pardon"],
    ["", "請問您希望幾點鐘出發到南港", "timing"],
    ["", "請問您希望幾點鐘上車", "timing"],
    ["", "在松壽路二十號上車在南港軟體園區二期下車是嗎", "route"],
    // Adjacent role-vs-place conflicts and mixed-place guard
    ["", "請問上車安排在南港軟體園區二期對嗎", "correct"],
    ["", "請問下車這邊是松壽路二十號對嗎", "correct"],
    ["", "請問要去的地方是松壽路二十號嗎", "correct"],
    ["", "請問上車要在松壽路二十號和南港軟體園區二期對嗎", "pardon"],
    // Multi-turn same-direction 要在 / 的地方 affirmations
    ["請問上車地址", "請問上車要在松壽路二十號對嗎", "affirm"],
    ["請問目的地", "請問下車要在南港軟體園區二期對嗎", "affirm"],
    ["請問上車地址", "請問上車的地方是松壽路二十號對嗎", "affirm"],
    ["請問目的地", "請問下車的地方是南港軟體園區二期對嗎", "affirm"],
    // Presence-only checks on pickup & dropoff (trad & simp)
    ["", "您現在在松壽路二十號對嗎", "pardon"],
    ["請問上車地址", "您在松壽路二十號對嗎", "pardon"],
    ["", "您目前在南港軟體園區二期嗎", "pardon"],
    ["請問目的地", "您是不是在示例南港軟體園區二期", "pardon"],
    ["", "请问您在示例南港软件园区二期对吗", "pardon"],
    // Arrival-time variants with 幾點鐘 / 幾點半 / 幾點幾分 & departure-time positives
    ["", "請問您希望幾點鐘前到南港", "pardon"],
    ["", "請問您希望幾點半到南港", "pardon"],
    ["", "到南港軟體園區二期要幾點鐘", "pardon"],
    ["", "請問您幾點鐘出發", "timing"],
    ["", "请问您几点钟上车", "timing"],
    // Unpunctuated joint route with 要在
    ["", "上車要在松壽路二十號下車要在南港軟體園區二期對嗎", "route"],
    ["", "上車要在南港軟體園區二期下車要在松壽路二十號對嗎", "correct"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("current-location nouns, arrival-to-destination timing, and directional boarding questions select the asked slot", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact 20-case Codex2 §0.7 probe on d9c683ad64
    ["請問上車地址", "您的目前位置是松壽路二十號對嗎", "pardon"],
    ["請問上車地址", "松壽路二十號是您的目前位置對嗎", "pardon"],
    ["", "您的目前位置是松壽路二十號對嗎", "pardon"],
    ["", "請問您幾點需要到南港", "pardon"],
    ["", "请问您几点需要到南港", "pardon"],
    ["", "請問您要搭車去哪裡", "dropoff"],
    ["", "請問您想坐車到哪裡", "dropoff"],
    ["", "請問您要去哪裡搭車", "pickup"],
    ["", "請問您要到哪裡坐車", "pickup"],
    ["請問上車地址", "您的上車位置是松壽路二十號對嗎", "affirm"],
    ["請問上車地址", "您目前在松壽路二十號對嗎", "pardon"],
    ["請問上車地址", "您要在松壽路二十號上車對嗎", "affirm"],
    ["", "請問您幾點需要上車", "timing"],
    ["", "請問您幾點需要出發到南港", "timing"],
    ["", "請問您幾點到南港", "pardon"],
    ["", "請問您要去哪裡", "dropoff"],
    ["", "請問您要從哪裡搭車到哪裡", "route"],
    ["", "您要搭車去南港軟體園區二期對嗎", "dropoff"],
    ["", "請問您目前在松壽路二十號對嗎", "pardon"],
    ["", "您要在松壽路二十號上車對嗎", "pickup"],
    // Adjacent current-location cases
    ["請問上車地址", "您的現在位置是松壽路二十號對嗎", "pardon"],
    ["請問上車地址", "请问您的当前位置是松寿路二十号对吗", "pardon"],
    ["請問上車地址", "您的所在地是松壽路二十號對嗎", "pardon"],
    ["", "請確認您的目前位置", "pardon"],
    ["", "您的目前位置是南港軟體園區二期對嗎", "pardon"],
    ["請問上車地址", "您的目前位置就是上車地點對嗎", "pardon"],
    // Adjacent arrival-time vs departure-time cases
    ["", "請問您幾點前需要到南港", "pardon"],
    ["", "請問您幾點打算到目的地", "pardon"],
    ["", "請問您幾點需要到園區街三號", "pardon"],
    ["", "請問您幾點需要下車", "pardon"],
    ["", "請問您搭車幾點需要到南港", "pardon"],
    ["", "請問您幾點要搭車到南港", "timing"],
    ["", "請問您幾點需要出發", "timing"],
    // Adjacent directional boarding/origin/destination & swap cases
    ["", "請問您搭車要去哪裡", "dropoff"],
    ["", "請問您坐車要到哪裡", "dropoff"],
    ["", "請問您要乘車去哪裡", "dropoff"],
    ["", "請問您要出發去哪裡", "dropoff"],
    ["", "請問您要搭車去什麼地方", "dropoff"],
    ["", "請問您要去哪個地方搭車", "pickup"],
    ["", "請問您要到哪邊坐車", "pickup"],
    ["", "請問您搭車要在哪裡", "pickup"],
    ["", "請問您要在哪裡搭車去哪裡", "route"],
    ["", "請問您要去哪裡搭車到哪裡", "route"],
    ["", "請問您要搭車去松壽路二十號對嗎", "correct"],
    ["", "請問您要到南港軟體園區二期搭車對嗎", "correct"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("pickup wait cues, clause-level arrival vs departure timing, and mentioned vs asked stop slots select only the asked field", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact 52-case Codex §0.7 probe on 32bddf4903
    ["", "請問要到什麼地方接您", "pickup"],
    ["", "請問您要去什麼地方搭車", "pickup"],
    ["", "请问您要到什么地方上车", "pickup"],
    ["", "請問您要搭車去什麼地方", "dropoff"],
    ["", "請問您想坐車到什麼地方", "dropoff"],
    ["", "請問司機要到哪裡接您", "pickup"],
    ["", "請問您要從什麼地方搭車到什麼地方", "route"],
    ["", "請問您要從哪裡去南港軟體園區二期", "pickup"],
    ["請問目的地", "好的，要去南港軟體園區二期，請問您要在哪裡上車", "pickup"],
    ["請問上車地址", "好的，從松壽路二十號出發，請問您要去哪裡", "dropoff"],
    ["", "請問從松壽路二十號上車要到哪裡下車", "dropoff"],
    ["", "您從松壽路二十號出發，到南港大概幾點", "pardon"],
    ["", "請問您搭車到南港會是幾點", "pardon"],
    ["", "請問您搭車到南港是幾點", "pardon"],
    ["", "請問您要搭車到南港，幾點要到", "pardon"],
    ["", "請問您要搭車到南港，幾點出發", "timing"],
    ["", "請問您幾點出發到南港", "timing"],
    ["", "請問您幾點搭車到南港", "timing"],
    ["", "您要現在出發到南港對嗎", "timing"],
    ["", "請問您現在要在哪裡上車", "pickup"],
    ["", "請問您現在要從哪裡出發", "pickup"],
    ["", "請問您現在要搭車去哪裡", "dropoff"],
    ["", "請問您要從哪裡上車，到哪裡下車", "route"],
    ["", "請問您現在要去哪裡上車", "pickup"],
    ["", "請問您在哪個地方上車", "pickup"],
    ["", "請問您要在哪個地點搭車", "pickup"],
    ["", "請問要到哪裡讓司機接您", "pickup"],
    ["", "請問您在哪個地點等車", "pickup"],
    ["", "請問您要從哪裡搭車去什麼地方", "route"],
    ["", "您好，請問您今天想從哪裡出發？", "pickup"],
    ["", "請問您現在需要叫車嗎", "timing"],
    ["", "請問您是要現在叫車還是預約", "timing"],
    ["", "請問司機要到哪裡等您上車", "pickup"],
    ["", "请问司机要到哪里等您上车", "pickup"],
    ["", "請問司機要到哪裡接您上車", "pickup"],
    ["", "請問要到哪裡等您搭車", "pickup"],
    ["", "請問您要到哪裡下車", "dropoff"],
    ["", "請問您要搭車到哪裡", "dropoff"],
    ["", "請問您要到哪裡搭車", "pickup"],
    ["", "請問您搭車到南港預計會是幾點", "pardon"],
    ["", "请问您搭车到南港预计会是几点", "pardon"],
    ["", "請問您到南港預計會是幾點", "pardon"],
    ["", "請問您預計幾點搭車到南港", "timing"],
    ["", "請問您預計幾點需要到南港", "pardon"],
    ["", "請問您搭車到南港，預計幾點出發", "timing"],
    ["", "請問您要搭車去哪裡", "dropoff"],
    ["", "請問您是現在要搭車還是預約", "timing"],
    ["", "請問您要從松壽路二十號去南港軟體園區二期對嗎", "route"],
    ["", "請問您要從南港軟體園區二期去松壽路二十號對嗎", "correct"],
    ["請問上車地址", "您目前的位置是松壽路二十號對嗎", "pardon"],
    ["請問上車地址", "您要在松壽路二十號上車對嗎", "affirm"],
    ["請問幾點出發", "您不想現在出發對嗎", "correct"],
    // Adjacent pickup wait/driver phrasing with 什麼地方 / 哪裡 & swap guards
    ["", "請問司機要到什麼地方等您上車", "pickup"],
    ["", "請問司機要到哪裡等您", "pickup"],
    ["", "請問要到什麼地方讓司機接您", "pickup"],
    ["", "請問司機要到南港軟體園區二期等您上車對嗎", "correct"],
    ["", "請問要到南港軟體園區二期讓司機接您對嗎", "correct"],
    // Adjacent clause-level arrival vs departure timing
    ["", "您從松壽路二十號出發到南港大概幾點", "pardon"],
    ["", "請問您到南港軟體園區二期，幾點出發", "timing"],
    ["", "請問您搭車到南港預計幾點出發", "timing"],
    ["", "請問您要搭車到南港，預計幾點到", "pardon"],
    ["", "請問您幾點出發，幾點到南港", "pardon"],
    // Adjacent mentioned vs asked single-slot & immediate-timing WH guard
    [
      "請問目的地",
      "好的，您的目的地是南港軟體園區二期，請問您的上車地址",
      "pickup",
    ],
    [
      "請問上車地址",
      "好的，您的上車地址是松壽路二十號，請問您的目的地",
      "dropoff",
    ],
    ["", "請問您從哪裡搭車去南港軟體園區二期", "pickup"],
    ["", "請問您現在要坐車到哪裡", "dropoff"],
    ["", "請問您現在要搭車去什麼地方", "dropoff"],
    ["", "好的，您現在要搭車，請問要去哪裡", "dropoff"],
    ["", "請問您現在要出發嗎，要去哪裡", "pardon"],
    ["", "請問您從松壽路二十號去南港軟體園區二期，請問幾位乘客", "party"],
    ["", "請問一位乘客在松壽路二十號上車對嗎", "pardon"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("shared pickup follow cues, unpunctuated/multi-question timing, and stated party mentions route only the asked slot", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact 44-case Codex §0.7 probe on 0637012179
    ["", "請問司機要到哪裡讓您上車", "pickup"],
    ["", "请问 司机 要 到 哪里 让 您 上车", "pickup"],
    ["", "請問司機要到哪裡讓您下車", "dropoff"],
    ["", "請問司機要到哪裡等您上車", "pickup"],
    ["", "請問您要到哪裡讓司機接您", "pickup"],
    ["", "請問您要到哪裡等司機來接您", "pickup"],
    ["", "请问 您 要 到 哪里 等 司机 来 接 您", "pickup"],
    ["", "請問司機要到哪裡讓您搭車", "pickup"],
    ["", "請問司機要到南港軟體園區二期讓您上車對嗎", "correct"],
    ["", "請問要到南港軟體園區二期等司機來接您對嗎", "correct"],
    ["", "請問司機要到松壽路二十號讓您上車對嗎", "pickup"],
    ["", "請問您幾點出發，幾點到南港", "pardon"],
    ["", "請問您幾點出發幾點到南港", "pardon"],
    ["", "请问 您 几点 出发 几点 到 南港", "pardon"],
    ["", "請問您幾點出發\n幾點到南港", "pardon"],
    ["", "請問您幾點出發到南港", "timing"],
    ["", "請問您幾點出發", "timing"],
    ["", "請問您幾點到南港", "pardon"],
    ["", "請問您搭車到南港會是幾點", "pardon"],
    ["", "請問您搭車到南港，會是幾點", "pardon"],
    ["", "請問您搭車到南港，預計幾點出發", "timing"],
    ["", "請問您現在要出發嗎，要去哪裡", "pardon"],
    ["", "请问 您 现在 要 出发 吗 要 去 哪里", "pardon"],
    ["", "請問您現在要搭車去哪裡", "dropoff"],
    ["請問幾位乘客", "好的，您是一位乘客，請問要去哪裡", "dropoff"],
    ["請問幾位乘客", "好的，您是一位乘客，請問要在哪裡上車", "pickup"],
    ["請問幾位乘客", "好的，您是一位乘客，請問幾點出發", "timing"],
    ["請問幾位乘客", "好的，一位乘客對嗎", "affirm"],
    ["請問幾位乘客", "好的，您是兩位乘客，請問要去哪裡", "correct"],
    ["", "請問幾位乘客要去哪裡", "pardon"],
    ["", "請問一位乘客在松壽路二十號上車對嗎", "pardon"],
    ["", "請問您要從松壽路二十號去南港軟體園區二期對嗎", "route"],
    ["", "請問您要從南港軟體園區二期去松壽路二十號對嗎", "correct"],
    ["", "請問要到哪裡讓您上車", "pickup"],
    ["", "請問司機要去哪裡讓您上車", "pickup"],
    ["", "請問您希望幾點出發到達南港軟體園區二期", "timing"],
    ["", "請問您到南港軟體園區二期，預計會是幾點", "pardon"],
    ["", "請問您幾點出發幾點到", "pardon"],
    ["", "好的，您是一位乘客，請問要去哪裡", "dropoff"],
    ["", "好的，您是一位乘客，請問要在哪裡上車", "pickup"],
    ["", "好的，您是一位乘客，請問幾點出發", "timing"],
    ["", "請問您現在要出發嗎要去哪裡", "pardon"],
    ["", "請問您要到哪裡等司機", "pickup"],
    ["", "請問您想在哪裡等司機", "pickup"],
    // Adjacent stated-party, pickup/dropoff follow, and per-question timing checks
    ["", "好 的 您 是 一 位 乘客 请问 要 去 哪里", "dropoff"],
    ["", "好的您是一位乘客請問您現在要出發嗎", "timing"],
    ["", "請問一位乘客對嗎要去哪裡", "pardon"],
    ["", "請問司機要在哪裡讓您下車", "dropoff"],
    ["", "請問司機要到哪裡等您下車", "dropoff"],
    ["", "請問司機要在哪裡讓您上車", "pickup"],
    ["", "請問要到松壽路二十號等司機對嗎", "pickup"],
    ["", "請問要到南港軟體園區二期等司機對嗎", "correct"],
    ["", "請問司機要在松壽路二十號讓您下車對嗎", "correct"],
    ["", "請問您想在什麼地方等司機", "pickup"],
    ["", "請問您搭車到南港，出發時間是幾點", "timing"],
    ["", "請問您幾點出發，幾點到達南港軟體園區二期", "pardon"],
    ["", "請問您幾點出發幾點到達", "pardon"],
    ["", "請問您幾點到達南港軟體園區二期", "pardon"],
    ["", "請問您到南港軟體園區二期\n預計會是幾點", "pardon"],
    ["", "請問您現在要出發對不對要去哪裡", "pardon"],
    ["", "請問您是不是現在要出發要去哪裡", "pardon"],
    ["", "好的，您是一位乘客，請問您現在要出發嗎", "timing"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("clause-local pickup/dropoff follow actions, road WH-forms, and newline pauses vs second questions", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact Codex 33-case probe from PR #4923 rework (f7a764584e)
    ["", "請問司機要到哪裡讓您上車", "pickup"],
    ["", "请问 司机 要 到 哪里\n让 您 上车", "pickup"],
    ["", "請問司機要到哪裡讓您下車", "dropoff"],
    ["", "请问 司机 要 到 哪里\n让 您 下车", "dropoff"],
    ["", "请问 您 要 到 哪里\n等 司机 来 接 您", "pickup"],
    ["", "請問您要到哪裡等司機來接您", "pickup"],
    ["", "請問您幾點出發\n幾點到南港", "pardon"],
    ["", "請問您幾點出發幾點\n到南港", "pardon"],
    ["", "请问 您 希望 几点 到 南港", "pardon"],
    ["", "请问 您 希望 几点\n到 南港", "pardon"],
    ["", "请问 您 希望 几点\n下车", "pardon"],
    ["", "请问 您 希望 几点\n出发", "timing"],
    ["", "請問您希望幾點出發到達南港軟體園區二期", "timing"],
    ["", "請問您現在要出發嗎要去哪裡", "pardon"],
    ["請問幾位乘客", "好的，您是一位乘客，請問要去哪裡", "dropoff"],
    ["請問幾位乘客", "好的，一位乘客對嗎", "affirm"],
    ["", "請問司機要到哪裡比較方便接您", "pickup"],
    ["", "請問司機要到哪裡才能接您上車", "pickup"],
    ["", "請問您要到哪條路上車", "pickup"],
    ["", "請問到哪裡方便您上車", "pickup"],
    ["", "請問到哪裡方便您下車", "dropoff"],
    ["請問上車地址", "請問到哪裡方便您上車", "pickup"],
    ["", "請問您要到哪個入口上車", "entrance"],
    ["", "請問您要到哪裡上車", "pickup"],
    ["", "請問您要到哪裡\n上車", "pickup"],
    ["", "請問司機要到南港軟體園區二期讓您上車對嗎", "correct"],
    ["", "請問司機要到南港軟體園區二期\n讓您上車對嗎", "correct"],
    ["", "請問司機要到松壽路二十號讓您上車對嗎", "pickup"],
    ["", "請問司機要到松壽路二十號\n讓您上車對嗎", "pickup"],
    ["", "請問您要到南港軟體園區二期等司機來接您對嗎", "correct"],
    ["", "請問您要到南港軟體園區二期\n等司機來接您對嗎", "correct"],
    ["請問幾點出發", "請問您幾點到南港", "pardon"],
    ["請問幾點出發", "請問您幾點\n到南港", "pardon"],
    // Adjacent intervening-word, road/street, and ambiguous-direction checks
    ["", "请问 您 要 到 哪 条 路 上车", "pickup"],
    ["", "請問您要到哪條路下車", "dropoff"],
    ["", "請問您要在哪條路上車", "pickup"],
    ["", "請問您要到哪條大道上車", "pickup"],
    ["", "請問司機要到哪裡比較方便讓您上車", "pickup"],
    ["", "請問司機要到哪裡比較方便讓您下車", "dropoff"],
    ["", "請問到哪裡比較方便", "pardon"],
    ["", "請問司機要到哪裡", "pardon"],
    ["", "請問司機要到哪裡比較方便", "pardon"],
    ["", "請問司機要載您到哪裡", "dropoff"],
    ["", "請問您要到哪個路口上車", "pardon"],
    ["", "請問司機要到南港軟體園區二期比較方便接您對嗎", "correct"],
    ["", "請問司機要到松壽路二十號比較方便接您對嗎", "pickup"],
    ["", "請問到松壽路二十號方便您下車對嗎", "correct"],
    ["", "請問到南港軟體園區二期方便您下車對嗎", "dropoff"],
    ["", "請問您要搭計程車去哪裡", "dropoff"],
    // Adjacent newline mid-clause pause vs genuine second-question checks
    ["", "請問司機要到哪裡\n比較方便接您", "pickup"],
    ["", "請問到哪裡\n方便您上車", "pickup"],
    ["", "請問到哪裡\n方便您下車", "dropoff"],
    ["", "請問您要到哪條路\n上車", "pickup"],
    ["", "請問您要到哪裡上車\n請問您要到哪裡下車", "route"],
    ["", "請問您要到哪裡上車\n現在要出發嗎", "pardon"],
    ["", "請問您現在要出發嗎\n要去哪裡", "pardon"],
    ["請問幾位乘客", "好的\n您是一位乘客\n請問要去哪裡", "dropoff"],
    ["請問幾位乘客", "好的\n一位乘客對嗎", "affirm"],
    ["", "請問您希望\n幾點\n到南港", "pardon"],
    ["", "請問您希望\n幾點\n出發", "timing"],
    ["", "請問您幾點出發\n請問您幾點\n到南港", "pardon"],
    ["", "請問您搭車到南港\n出發時間是幾點", "timing"],
    ["", "請問您搭車到南港\n會是幾點", "pardon"],
    ["", "請問您要到南港軟體園區二期\n在松壽路二十號上車對嗎", "route"],
    ["", "請問您從松壽路二十號出發到達南港軟體園區二期", "route"],
    ["", "請問司機要到南港軟體園區二期\n比較方便接您對嗎", "correct"],
    ["", "請問司機要到松壽路二十號\n比較方便接您對嗎", "pickup"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("agent follow-up remarks, unpunctuated new questions, and ambiguous directional WH tails never substitute pickup or dropoff", async (t) => {
  for (const [firstQuestion, followUp, expected] of [
    // Exact Codex 35-case focused regression probe from PR #4923 rework (31ad476fea)
    ["", "請問您要去哪裡", "dropoff"],
    ["", "請問您要去哪裡我幫您叫車", "dropoff"],
    ["", "請問您要去哪裡我直接幫您叫車", "dropoff"],
    ["", "請問您要去哪裡，我直接幫您叫車", "dropoff"],
    ["", "请问 您 要 去 哪里\n我 直接 帮 您 叫车", "dropoff"],
    ["", "請問您要去哪裡我直接幫您安排", "dropoff"],
    ["", "請問您要到哪裡我幫您安排接送", "dropoff"],
    ["", "請問您上車後要去哪裡我直接幫您安排", "dropoff"],
    ["請問幾位乘客", "請問您要去哪裡我直接幫您叫車", "dropoff"],
    ["請問要去哪裡", "請問您要去哪裡我直接幫您叫車", "dropoff"],
    ["", "請問司機要到哪裡比較方便接您", "pickup"],
    ["", "請問到哪裡方便您下車", "dropoff"],
    ["", "請問您要到哪條路上車", "pickup"],
    ["", "請問您要到哪條路下車", "dropoff"],
    ["", "请问 您 要 到 哪 条 路上 上去", "pardon"],
    ["", "請問您現在在哪裡我直接幫您叫車", "pardon"],
    ["", "請問您要到哪裡下車我直接幫您叫車", "dropoff"],
    ["", "請問您要去南港軟體園區二期我直接幫您安排對嗎", "dropoff"],
    ["", "請問您要去松壽路二十號我直接幫您安排對嗎", "correct"],
    ["", "請問您要去松壽路二十號對嗎", "correct"],
    ["", "請問您要去南港軟體園區二期對嗎", "dropoff"],
    ["", "請問您要去哪裡我可以直接安排司機到松壽路二十號接您", "dropoff"],
    ["", "請問您要去哪裡我可以安排司機到松壽路二十號接您", "dropoff"],
    ["", "請問您要去哪裡我會請司機來接您", "dropoff"],
    ["", "請問您要到哪個入口上車", "entrance"],
    ["", "請問您有帶行李嗎", "needs"],
    ["", "請問您的聯絡電話", "contact"],
    ["請問幾位乘客", "一位乘客對嗎", "affirm"],
    ["", "請問您要去哪裡搭車", "pickup"],
    ["", "請問您要去哪裡讓司機直接接您上車", "pickup"],
    ["", "好的目的地是南港請問上車地址是什麼", "pickup"],
    ["", "好的目的地是南港請問上車地址是哪裡", "pickup"],
    ["", "請問您要去哪裡\n上車地點是哪裡", "route"],
    ["", "請問您希望幾點\n到南港", "pardon"],
    ["", "請問您希望幾點\n出發", "timing"],
    // Adjacent agent follow-up remarks (unpunctuated, comma, newline)
    ["", "請問您要去哪裡我直接為您安排", "dropoff"],
    ["", "請問您要去哪裡我直接幫你安排", "dropoff"],
    ["", "請問您要去哪裡我馬上幫您叫車", "dropoff"],
    ["", "請問您要去哪裡我們會請司機來接您", "dropoff"],
    ["", "請問您要去哪裡這邊幫您安排", "dropoff"],
    ["", "請問您要去哪裡，我會請司機來接您", "dropoff"],
    ["", "請問您要去哪裡\n我會請司機來接您", "dropoff"],
    // Explicit place + agent remarks (consistent and swapped)
    ["", "請問您要去哪裡我可以直接安排司機到南港軟體園區二期接您", "correct"],
    ["", "請問您要在松壽路二十號上車我直接幫您安排對嗎", "pickup"],
    ["", "請問您要在南港軟體園區二期上車我直接幫您安排對嗎", "correct"],
    ["", "請問您要去南港軟體園區二期\n我直接幫您安排對嗎", "dropoff"],
    ["", "請問您要去松壽路二十號，我直接幫您安排對嗎", "correct"],
    // Multi-turn with agent remarks
    ["請問目的地", "請問您要去南港軟體園區二期我直接幫您安排對嗎", "pardon"],
    ["請問上車地址", "請問您要去松壽路二十號我直接幫您安排對嗎", "correct"],
    ["請問目的地", "好的目的地是南港請問上車地址是什麼", "pickup"],
    // Unpunctuated new-question boundaries & immediate-timing remark guard
    ["", "好的目的地是南港上車地址是什麼", "pickup"],
    ["", "好的目的地是南港那請問上車地址是什麼", "pickup"],
    ["", "好的上車地址是松壽路二十號請問目的地是什麼", "dropoff"],
    ["", "請問您要去哪裡上車地址是什麼", "route"],
    ["", "請問您現在在哪裡我馬上幫您叫車", "pardon"],
    ["", "請問您現在在哪裡\n我直接幫您叫車", "pardon"],
    // Ambiguous directional WH tails and clean positives
    ["", "請問您要到哪條路上", "pardon"],
    ["", "請問您要到哪裡上去", "pardon"],
    ["", "請問您要去哪裡大車", "pardon"],
    ["", "請問您要去哪裡呢", "dropoff"],
    ["", "請問您要到哪個上車點", "pickup"],
    ["", "請問您要到哪個下車點", "dropoff"],
    ["", "請問司機要到哪裡直接接您上車", "pickup"],
    ["", "請問要到哪裡接一下", "pickup"],
    ["", "請問您要到哪裡接一下", "pardon"],
    ["", "請問您這邊要叫車去哪裡", "dropoff"],
  ]) {
    const s = await open(t, false);
    if (firstQuestion) {
      s.heard = firstQuestion;
      const prev = await s.reply();
      assert.equal(prev.status, "would_play", firstQuestion);
      s.receive(false, wav, prev.transcoded_sha256);
    }
    s.heard = followUp;
    const row = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [row.branch, row.status, row.transcoded_sha256],
      [expected, media ? "would_play" : "blocked", media?.transcoded_sha256],
      firstQuestion + "|" + followUp,
    );
    if (!media) assert.equal(row.reason, "missing_branch_audio", followUp);
    assert.notEqual(row.transcoded_sha256, confirm.sha256, followUp);
    assert.notEqual(row.transcoded_sha256, request.sha256, followUp);
  }
});

test("question-final 呢, independent driver remarks, and caller-local B01 branch limits stay accurate", async (t) => {
  const A = ["您的聲音有點小", "我沒有聽清楚"];
  const B = ["請問上車地址", "請問您的上車地點", "請問您要在哪裡上車"];
  const C = ["請問幾位乘客", "請問乘客人數", "幾位乘客"];
  const D = ["請再說一次完整需求", "請再說一次完整需求"];
  const Q = "請問您上車後要去哪裡呢";
  const R = "請問您要去哪裡呢";
  const S = "司機會來接您";
  const d = "dropoff";
  const pUp = "pickup";
  const tm = "timing";

  const cases = [
    // Codex PR #4923 36-case probe (verbatim)
    [Q, d],
    [Q + "，" + S, d],
    [Q + "\n" + S, d],
    [Q + S, d],
    ["请问 您 上车后 要 去 哪里 呢 司机 会 来 接 你", d],
    [Q + S, d, "請問在哪裡上車"],
    [Q + S, d, "請問幾位乘客"],
    [R + S, d],
    [R + "稍後會有司機來接您", d],
    [R + "我會找司機來接您", d],
    [R + "我會請司機來接您", d],
    ["請問您上車後要去哪裡" + S, d],
    ["請問您從松壽路二十號出發要去哪裡呢" + S, d],
    ["請問您要去哪裡讓司機來接您", pUp],
    ["請問您要到哪裡等司機來接您", pUp],
    ["請問要到哪裡接您上車", pUp],
    ["請問您要去哪裡下車", d],
    ["請問您的上下車地點", "route"],
    ["請問要去松壽路二十號對嗎", "correct"],
    ["請問您要在哪個門上車", "entrance"],
    ["請問您要去哪裡我直接幫您安排", d],
    ["请问 你 要 到 哪 条 路上 上去", "pardon"],
    ["請問您什麼時候出發", tm, ...A],
    ["請問您幾點出發", tm, ...A],
    ["請問您要在哪裡搭車", pUp, ...A],
    ["請問您要在哪裡上車", pUp, ...A],
    ["請問您要在哪個門上車", "entrance", ...A],
    ["請問您的聲音怎麼了", "stop", ...A],
    ["請問您幾點上車", tm, ...B],
    ["請問您幾點出發", tm, ...B],
    ["請問您要在哪個門上車", "entrance", ...B],
    ["請問您的上車地點", "stop", ...B],
    ["請問您有行李嗎", "needs", ...C],
    ["請問乘客人數", "stop", ...C],
    ["請再說一次完整需求", "stop", ...D],
    ["請再說一次目的地", d, ...D],
    // Additional edge cases
    ["請問您上車後要去哪裡讓司機來接您", "pardon"],
    ["請問您上車後要去哪裡等司機", "pardon"],
    ["請問您從松壽路二十號出發要去哪裡司機會來接您", d],
    ["請問您要去哪裡司機會來接您", d],
    ["請問您要去哪裡待會司機會來接您", d],
    ["請問您要去哪裡稍後會有司機來接您", d],
    ["請問您要去哪裡我會找司機來接您", d],
    ["請問您要去哪裡呢司機要到哪裡接您", "route"],
    ["請問您現在在哪裡呢司機會馬上接您", "pardon"],
    ["請問司機呢要到哪裡", "pardon"],
    ["請問您要到哪裡司機會比較方便接您", pUp],
    ["請問您要去哪裡司機會到南港軟體園區二期接您", "correct"],
    ["請問您要去哪裡司機會到松壽路二十號接您", d],
    ["請再說一次您要什麼時候出發", tm, ...D],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected === "stop") {
      assert.equal(r.status, "blocked", i + ":" + q);
      assert.match(r.reason, /^(branch_limit|no_branch)$/u, i + ":" + q);
      continue;
    }
    const m = auxRow(expected).media;
    assert.deepEqual(
      [r.branch, r.status, r.transcoded_sha256],
      [expected, m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }

  // Total maxTurns (10) limit: 1 request + 3 pickup + 3 dropoff + 3 party = 10 turns.
  const maxTurnCall = await open(t, false);
  for (const q of [
    ...B,
    "請問您要去哪裡",
    "請問目的地是哪裡",
    "請問要在哪裡下車",
    ...C,
  ]) {
    maxTurnCall.heard = q;
    const p = await maxTurnCall.reply();
    assert.equal(p.status, "would_play", q);
    maxTurnCall.receive(false, wav, p.transcoded_sha256);
  }
  maxTurnCall.heard = "請問您幾點出發";
  const overLimit = await maxTurnCall.reply();
  assert.equal(overLimit.status, "blocked");
  assert.equal(overLimit.reason, "branch_limit");

  // Valid armed summary after 2 pardon + 3 pickup (6 turns < maxTurns) still confirms.
  const afterLimits = await open(t, false);
  const preReadback = [...A, ...B];
  for (const [i, q] of preReadback.entries()) {
    afterLimits.heard = q;
    const p = await afterLimits.reply();
    assert.equal(p.status, "would_play", q);
    afterLimits.receive(i === preReadback.length - 1, wav, p.transcoded_sha256);
  }
  afterLimits.pinned.armedAtInputEpoch = afterLimits.slot.input_epoch;
  afterLimits.heard =
    "即时叫车 上车 示例市信义区松寿路二十号 下车 示例市南港区园区街三号 乘客一位 预估费率依跳表计费 请问正确吗";
  const confirmed = await afterLimits.reply();
  assert.equal(confirmed.status, "would_play");
  assert.equal(confirmed.branch, "confirm");
  assert.equal(confirmed.origin, "original_case_turn");
  assert.equal(confirmed.transcoded_sha256, confirm.sha256);
  assert.equal(afterLimits.pins, 1);
});

test("place vs date/timeslot, vehicle-type, person-identity asks and acknowledged stop statements stay accurate", async (t) => {
  const cases = [
    // Verbatim Codex PR #4923 33-case probe (9b5285a078)
    ["請問您要在哪裡上車", "pickup"],
    ["請問您要在哪一個地點搭車", "pickup"],
    ["請問您要在哪一天上車", "timing"],
    ["请问您要在哪一天上车", "timing"],
    ["請問您要哪天出發", "timing"],
    ["請問要預約哪一天上車", "correct"],
    ["請問您要在哪一個時段搭車", "timing"],
    ["請問您計劃哪一天下車", "pardon"],
    ["請問您是幾月幾號上車", "timing"],
    ["請問您要哪種車來接您", "needs"],
    ["請問您要哪一種車來接您", "needs"],
    ["請問您要哪種計程車來接您", "needs"],
    ["請問您希望哪位司機來接您", "pardon"],
    ["請問是哪一位乘客要搭車", "pardon"],
    ["請問您要哪一種車來接您", "needs", "請問您的上車地點"],
    ["請問您要哪天出發", "timing", "請問您的上車地點"],
    ["請問您幾點上車", "timing"],
    ["請問您要在哪裡下車", "dropoff"],
    ["請問您要在哪條路上車", "pickup"],
    ["請問您哪裡上車要去哪裡", "route"],
    ["好的我知道您的上車地點了請問您要去哪裡", "dropoff", "請問您的上車地點"],
    ["好的我知道了請問您要去哪裡", "dropoff", "請問您的上車地點"],
    ["上車地址我知道了，請問目的地是哪裡", "dropoff", "請問您的上車地點"],
    [
      "您的上車地點我已經記下來了，請問您要去哪裡",
      "dropoff",
      "請問您的上車地點",
    ],
    ["好的我知道目的地了請問上車地點", "pickup", "請問您要去哪裡"],
    ["好的我知道了請問上車地點", "pickup", "請問您要去哪裡"],
    ["我已經知道您的目的地了，請問您要在哪裡上車", "pickup", "請問您要去哪裡"],
    ["請問您的上車地點和目的地", "route"],
    ["請問您要預約哪天出發", "correct"],
    ["請問您要在哪個門上車", "entrance"],
    [
      "請問您要哪一種車來接您",
      "needs",
      "請問上車地址",
      "請問您的上車地點",
      "請問您要在哪裡上車",
    ],
    ["請問您上車後要去哪裡呢司機會來接您", "dropoff"],
    ["請問您要去哪裡呢司機會來接您", "dropoff"],
    // Adjacent vehicle-type variants
    ["請問您要哪一款車來接您", "needs"],
    ["請問您要哪種專車", "needs"],
    ["請問您要哪台車來接您", "needs"],
    ["請問您要什麼計程車", "needs"],
    // Adjacent person-identity variants
    ["請問是哪位要搭車", "pardon"],
    ["請問誰要搭車", "pardon"],
    ["請問是哪個司機來接您", "pardon"],
    ["請問是哪一個乘客", "pardon"],
    ["請問現在的聯絡人是誰", "contact"],
    // Adjacent date/timeslot & house-number boundary variants
    ["請問您幾號上車", "timing"],
    ["請問您幾號下車", "pardon"],
    ["請問您哪一天到達南港", "pardon"],
    ["請問今天幾月幾號", "pardon"],
    ["請問您要哪天去南港", "pardon"],
    ["請問您哪一天要去哪裡", "pardon"],
    ["請問您哪一天要在哪裡上車", "pardon"],
    ["請問松壽路幾號上車", "pickup"],
    ["請問上車地址是幾號", "pickup"],
    ["請問上車的門牌幾號", "pickup"],
    ["請問從哪上車", "pickup"],
    ["請問您要預約幾點上車", "correct"],
    ["請問您要現在出發還是預約", "timing"],
    // Acknowledged-field statement vs open-ask / negation / contradiction guards
    ["好的我知道您的上車地點了您要去哪裡", "dropoff", "請問您的上車地點"],
    ["上車地址我知道了目的地是哪裡", "dropoff", "請問您的上車地點"],
    ["好的我知道目的地了上車地點是哪裡", "pickup", "請問您要去哪裡"],
    [
      "好的 我 知道 您 的 上车 地点 了 请问 您 要 去 哪里",
      "dropoff",
      "請問您的上車地點",
    ],
    [
      "您 的 上车 地点 我 已经 记 下来 了 请问 您 要 去 哪里",
      "dropoff",
      "請問您的上車地點",
    ],
    [
      "我 已经 知道 您 的 目的地 了 请问 您 要 在 哪里 上车",
      "pickup",
      "請問您要去哪裡",
    ],
    ["好的，您的上車地點和目的地我都記下來了，請問幾位乘客", "party"],
    ["我不知道您的上車地點，請問您要去哪裡", "route", "請問您的上車地點"],
    ["您的上車地點我還沒記下來，請問您要去哪裡", "correct", "請問您的上車地點"],
    ["我想知道您的上車地點，請問您要去哪裡", "route", "請問您的上車地點"],
    ["好的，請確認您的上車地點，請問您要去哪裡", "route", "請問您的上車地點"],
    [
      "好的我知道您的上車地點在南港了，請問您要去哪裡",
      "correct",
      "請問您的上車地點",
    ],
    [
      "好的我知道您的上車地點了，請問您要去松壽路二十號對嗎",
      "correct",
      "請問您的上車地點",
    ],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    const m = auxRow(expected).media;
    assert.deepEqual(
      [r.branch, r.status, r.transcoded_sha256],
      [expected, m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("district WH place asks, acknowledged-clause isolation, and unresolved open-WH pardon guards stay accurate", async (t) => {
  const P = "請問上車地址";
  const D = "您要去哪裡";
  const N = "請問幾位乘客";
  const cases = [
    // Verbatim Codex PR #4923 25-case probe (f5675d4916)
    ["您要去南港請問您從哪裡上車", "pickup"],
    ["您要去南港請問您從哪一區上車", "pickup"],
    ["您要去南港请问您从哪一区上车", "pickup"],
    ["您的目的地是南港軟體園區二期，請問您從哪一區上車", "pickup", D],
    ["我知道您的目的地是南港了，請問您從哪一區上車", "pickup", D],
    ["從松壽路上車要去哪裡", "dropoff"],
    ["從松壽路上車要去哪一區", "dropoff"],
    ["上車地點是松壽路二十號，請問您想去哪一區", "dropoff", P],
    ["好的您是一位乘客請問您從哪裡上車", "pickup", N],
    ["好的您是一位乘客請問您從哪個區上車", "pickup", N],
    ["好的您是一位乘客請問您要去哪個區", "dropoff", N],
    ["好的您要現在出發請問您從哪個區上車", "pickup"],
    ["請問您從哪裡上車要去哪裡", "route"],
    ["請問您從哪一區上車要去哪裡", "route"],
    ["請問您從哪裡上車要去哪一區", "route"],
    ["請問您從哪個地標上車要去哪裡", "pardon"],
    ["好的您是一位乘客請問您要去哪一站", "pardon", N],
    ["好的您是一位乘客請問您從哪個城市出發", "pardon", N],
    ["請問您從哪一區上車", "pickup"],
    ["請問您要在哪一天上車", "timing"],
    ["請問您要哪一種車來接您", "needs"],
    ["請問您希望哪位司機來接您", "pardon"],
    ["好的我知道您的上車地點了請問您要去哪裡", "dropoff", P],
    ["請問您要在哪個入口上車", "entrance"],
    ["您要去南港請問您從哪一區上車", "pickup", D, D, D],
    // District and road-segment variants
    ["請問您從哪個行政區上車", "pickup"],
    ["請問您從哪一行政區出發", "pickup"],
    ["請問您從什麼區上車", "pickup"],
    ["請問您從甚麼區上車", "pickup"],
    ["請問您從哪一段路上車", "pickup"],
    ["請問上車在哪一區", "pickup"],
    ["請問目的地是哪一區", "dropoff"],
    ["請問您從哪一區上車要去哪一區", "route"],
    ["請問您從哪裡上車要去哪個行政區", "route"],
    ["請問是在信義區哪一區或哪一段路附近呢", "pardon"],
    // Unresolved open WH with stated/acknowledged fields & two-stop prompts
    ["好的您是一位乘客請問您要去哪個城市", "pardon", N],
    ["好的您是一位乘客請問您從哪個城市出發", "pardon", N, N, N],
    ["您要去南港請問您從哪個地標上車", "pardon", D, D, D],
    ["好的您要現在出發請問您從哪個城市上車", "pardon"],
    ["從松壽路上車要去哪一站", "pardon"],
    ["請問您從哪裡上車要去哪個地標", "pardon"],
    ["好的我知道您的目的地是南港了，請問您從哪個城市出發", "pardon", D],
    ["我知道您的目的地是南港了", "pardon"],
    ["請問您從什麼城市出發", "pardon"],
    ["請問您要前往什麼城市", "pardon"],
    ["請問您幾點出發，需要什麼服務", "pardon"],
    ["請問您的上車地點是什麼顏色", "pardon"],
    // Wrong-district / swap / negation guards preserved
    ["請問您從大安區上車", "correct"],
    ["請問您從南港區上車要去哪裡", "correct"],
    ["請問您不去信義區對嗎", "correct"],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    const m = auxRow(expected).media;
    assert.deepEqual(
      [r.branch, r.status, r.transcoded_sha256],
      [expected, m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("unresolved polar/directive follow-up questions never fall back to previously stated fields", async (t) => {
  const P = "請問上車地址";
  const D = "您要去哪裡";
  const N = "請問幾位乘客";
  const T = "您要現在出發嗎";
  const A = "好的您是一位乘客";
  const U = "請問您有其他需求嗎";
  const cases = [
    // Verbatim Codex PR #4923 27-case probe (81f97e04dd)
    [U, "needs"],
    [A + U, "needs", N],
    ["好的您是一位乘客请问您有其他需求吗", "needs", N],
    [A + "，請問您還有其他需求嗎", "needs", N],
    [A + "請問您是否有其他需求", "needs", N],
    [A + "請問您需要協助上車嗎", "needs", N],
    [A + "請問是本人乘車嗎", "contact", N],
    ["好的您要從松壽路上車" + U, "needs", P],
    ["好的您要去南港" + U, "needs", D],
    ["好的您要現在出發" + U, "needs", T],
    [A + U, "needs", N, N, N],
    [A + "請問您有特殊需求嗎", "needs", N],
    [A + "請問您有行李嗎", "needs", N],
    [A + "請問是本人搭車嗎", "contact", N],
    [A + "請問您的聯絡電話", "contact", N],
    [A + "請問您要在哪個入口上車", "entrance", N],
    [A + "請問您從哪個城市出發", "pardon", N],
    [A + "請問您從哪一區上車", "pickup", N],
    [A + "請問您要去哪裡", "dropoff", N],
    [A + "請問要現在出發嗎", "timing", N],
    ["好的您要去南港請問幾位乘客", "party", D],
    ["好的您要去南港請問現在出發嗎", "timing", D],
    ["一位乘客對嗎", "affirm", N],
    ["不是一位乘客對嗎", "correct", N],
    ["請問您從哪一區上車要去哪裡", "route"],
    ["請再說一次", "pardon", N],
    ["請再說一次完整需求", "request", N],
    // Novel/unlisted polar & directive questions with 請問 + 嗎 across all stated fields & after 3 prior turns
    [A + "請問您是會員嗎", "pardon", N],
    ["好的您要從松壽路上車請問您是會員嗎", "pardon", P],
    ["好的您要去南港請問您是會員嗎", "pardon", D],
    ["好的您要現在出發請問您是會員嗎", "pardon", T],
    [A + "請問您是會員嗎", "pardon", N, N, N],
    ["好的您要從松壽路上車請問您是會員嗎", "pardon", P, P, P],
    ["好的您要去南港請問您是會員嗎", "pardon", D, D, D],
    ["好的您要現在出發請問您是會員嗎", "pardon", T, T, T],
    [A + "請問您有折價券嗎", "pardon", N],
    [A + "請問您需要開冷氣嗎", "pardon", N],
    // Without 請問 (comma, newline, unpunctuated)
    [A + "，您是會員嗎", "pardon", N],
    [A + "\n您是會員嗎", "pardon", N],
    [A + "您是會員嗎", "pardon", N],
    ["好的您要從松壽路上車您是會員嗎", "pardon", P],
    ["好的您要去南港您是會員嗎", "pardon", D],
    ["好的您要現在出發您是會員嗎", "pardon", T],
    // Polar 是否 / 有沒有 / A不A / AB不AB / trailing 呢 / directive 麻煩提供
    [A + "請問您是否趕時間", "pardon", N],
    [A + "請問您有沒有備註", "pardon", N],
    [A + "請問您介不介意拼車", "pardon", N],
    [A + "請問您方便不方便等一下", "pardon", N],
    [A + "，那備註呢", "pardon", N],
    [A + "，麻煩提供一下會員編號", "pardon", N],
    // Unsupported needs / contact variants & generic assistance pardon
    ["請問需要協助下車嗎", "needs"],
    ["請問需要上下車協助嗎", "needs"],
    ["請問這趟是代叫車嗎", "contact"],
    ["請問是幫朋友叫車嗎", "contact"],
    [A + "，請問需要收據嗎", "needs", N],
    ["請問有什麼我可以協助您的", "pardon"],
    // Asked-clause polar confirmation wins over prior stated field; multi-turn mixed affirm rejected
    [A + "，請問您要在松壽路二十號上車嗎", "pickup", N],
    ["好的您要從松壽路上車，請問您要去南港軟體園區二期嗎", "dropoff", P],
    ["好的您要去南港，請問您是一位乘客嗎", "party", D],
    ["好的您要現在出發，請問您是一位乘客嗎", "party", T],
    ["好的您要去南港，請問您現在要出發對嗎", "pardon", T],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected !== "request")
      assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    const m = auxRow(expected).media;
    assert.deepEqual(
      [r.branch, r.status, r.transcoded_sha256],
      [expected, m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("whole-clause polar propositions and bare-field prompts never substitute stated fields for unresolved asks", async (t) => {
  const P = "請問上車地址";
  const D = "您要去哪裡";
  const N = "請問幾位乘客";
  const T = "您要現在出發嗎";
  const A = "好的您是一位乘客";
  const U = "請問您有其他需求嗎";
  const H = "需要幫忙嗎";
  const A1 = "您一個人";
  const Q = "請問";
  const E = "needs/pardon";
  const cases = [
    // Verbatim Codex PR #4923 26-case probe (2460445d87)
    [Q + "您" + H, E, N],
    [A1 + H, E, N],
    [Q + A1 + H, E, N],
    ["请问您一个人需要帮忙吗", E, N],
    [Q + A1 + "需要協助嗎", E, N],
    [Q + A1 + "需要幫忙上車嗎", E, N],
    [Q + A1 + "可以自己上車嗎", E, N],
    [Q + "您在松壽路上車" + H, E, P],
    [Q + "您去南港" + H, E, D],
    [Q + "您現在出發" + H, E, T],
    [Q + A1 + H, E, N, N, N],
    [Q + "您的上車地點方便停車嗎", "entrance/needs/pardon", P],
    [Q + "您的目的地方便停車嗎", "entrance/needs/pardon", D],
    [Q + A1 + "需要協助上車嗎", "needs", N],
    [Q + "一位乘客是您自己嗎", "contact/pardon", N],
    [Q + A1 + "嗎", "party", N],
    [Q + "您在松壽路上車嗎", "pickup", P],
    [Q + "您去南港嗎", "dropoff", D],
    [Q + "您現在出發嗎", "timing", T],
    [A + U, "needs", N],
    [A + "請問您是會員嗎", "pardon", N],
    ["一位乘客對嗎", "affirm", N],
    ["不是一位乘客對嗎", "correct", N],
    ["請問您從哪一區上車要去哪裡", "route"],
    ["請再說一次", "pardon", N],
    ["請再說一次完整需求", "request", N],
    // Adjacent same-clause unresolved predicates (with/without 請問, comma/tag, after 3 prior turns)
    [A1 + "需要協助嗎", "pardon", N],
    [A1 + "需要幫忙上車嗎", "pardon", N],
    [A1 + "可以自己上車嗎", "pardon", N],
    [A1 + "需要幫忙，對嗎", "pardon", N],
    [Q + "您一個人是不是需要幫忙", "pardon", N],
    [Q + "您在松壽路上車方便停車嗎", "pardon", P],
    [Q + "您在松壽路上車" + H, "pardon", P, P, P],
    [Q + "您去南港" + H, "pardon", D, D, D],
    [Q + "您現在出發" + H, "pardon", T, T, T],
    [Q + "您要現在出發到南港" + H, "pardon", T],
    // Bare role nouns carrying unresolved predicates across all B01 fields
    [Q + "您的上車地點好找嗎", "pardon", P],
    [Q + "您的上車地點可以臨停嗎", "pardon", P],
    [Q + "您的目的地是公司嗎", "pardon", D],
    [Q + "您的上下車地點方便停車嗎", "pardon"],
    [Q + "您的人數確定可以嗎", "pardon", N],
    [Q + "您的出發時間會趕時間嗎", "pardon", T],
    ["您的上車地點方便停車嗎", "pardon", P],
    ["您的目的地方便停車嗎", "pardon", D],
    // WH + polar trailing predicate and agent-remark safety checks
    [Q + "幾位乘客需要幫忙嗎", "pardon", N],
    [Q + "您在哪裡上車方便停車嗎", "pardon", P],
    [Q + "您要去南港需要我幫您安排嗎", "pardon", D],
    [Q + "您要去南港我直接幫您搬行李對嗎", "needs", D],
    [Q + "您要去南港我直接幫您開冷氣對嗎", "pardon", D],
    // Valid B01 bare-field and polar positives preserved
    [Q + "您的上車地點", "pickup"],
    [Q + "您的目的地", "dropoff"],
    [Q + "您的上下車地點", "route"],
    [Q + "您的上車地點和目的地", "route"],
    [Q + "您的乘客人數", "party"],
    [Q + "您的出發時間", "timing"],
    [Q + "您要去南港軟體園區二期我直接幫您安排對嗎", "dropoff"],
    [Q + "您要在松壽路二十號上車我直接幫您安排對嗎", "pickup"],
    [Q + "您是現在出發還是預約", "timing"],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected !== "request")
      assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    assert.ok(
      expected.split("/").includes(r.branch),
      i + ":" + q + " -> " + r.branch + " (" + (r.reason || r.status) + ")",
    );
    const m = auxRow(r.branch).media;
    assert.deepEqual(
      [r.status, r.transcoded_sha256],
      [m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("whole-clause open-WH verification and door-vs-house-number boundary stop unsupported asks without substituting B01 fields", async (t) => {
  const N = "請問幾位乘客";
  const T = "請問幾點出發";
  const P = "請問從哪裡上車";
  const E = "needs/pardon";
  const C = "contact/pardon";
  const H = "請問幾位乘客需要幫忙";
  const cases = [
    // Verbatim Codex PR #4923 35-case probe (96b866f571)
    ["请问几位乘客", "party"],
    ["请问有几位乘客需要帮忙", E],
    ["请问有几位乘客需要协助", E],
    ["请问几位乘客需要帮忙上车", E],
    ["请问几位乘客需要协助上车", "needs"],
    ["请问需要几位司机", E],
    ["请问您希望几点出发", "timing"],
    ["请问您几点方便回电", C],
    ["请问您什么时候方便回电", C],
    ["请问您什么时候需要帮忙", E],
    ["请问您从哪里上车", "pickup"],
    ["请问您从哪里打来的", C],
    ["请问您是从哪里打来的", C],
    ["请问您从哪里来电", C],
    [H + "嗎", "pardon", N],
    [H, E, N],
    [H, E, N, N, N],
    ["請問幾位乘客需要協助上車", "needs", N],
    ["請問您希望司機幾點打給您", C, T],
    ["請問您幾點方便回電", C, T, T, T],
    ["請問您從哪裡打來的", C, P],
    ["請問您從哪裡打來的", C, P, P, P],
    ["請問您幾點上車", "timing"],
    ["請問您幾點下車", "pardon"],
    ["請問您從哪裡出發", "pickup"],
    ["您要去哪裡", "dropoff"],
    ["請問您從哪裡到哪裡", "route"],
    ["一位乘客對嗎", "affirm", N],
    ["請問上車門牌幾號", "pickup"],
    ["請問上車的門牌幾號", "pickup"],
    ["請問要在哪個車門上車", "entrance"],
    ["請問乘客人數是多少", "party"],
    ["請問乘客人數是多少人", "party"],
    ["請再說一次", "pardon", N],
    ["請再說一次完整需求", "request", N],
    // Adjacent open-WH target/action/constraint regressions (without 嗎)
    ["請問幾位乘客要坐前座", "pardon"],
    ["請問需要幾位駕駛", "pardon"],
    ["請問幾位乘客，需要幫忙", "pardon", N],
    ["請問有幾位乘客需要幫忙，請問幾位乘客", "pardon", N],
    ["請問乘客人數", "party"],
    ["請問乘客人數有幾位", "party"],
    ["請問搭車人數是多少", "party"],
    ["請問總共幾位乘客", "party"],
    ["請問您幾點方便聯絡", "contact"],
    ["請問您幾點有空", "pardon"],
    ["請問您幾點出發需要幫忙", "pardon", T],
    ["請問您幾點出發，方便回電", "pardon", T],
    ["請問您哪一天上車方便回電", "pardon", T],
    ["請問您希望司機幾點通知您", "pardon", T],
    ["請問您搭車到南港預計幾點出發需要幫忙", "pardon"],
    ["請問您希望司機幾點來接您", "timing"],
    ["請問上車時間是什麼時候", "timing"],
    ["請問您從哪裡聽說我們的", "pardon", P],
    ["請問您從哪裡撥打的", "pardon", P],
    ["請問您從哪裡打來的要去哪裡", "pardon"],
    ["請問您從哪裡上車需要幫忙", "pardon", P],
    ["請問您在哪裡上車方便停車", "pardon", P],
    ["請問您在哪裡上車需要幫忙", "pardon", P],
    ["請問您要到哪裡下車方便停車", "pardon"],
    ["請問您從哪裡去南港軟體園區二期需要幫忙", "pardon"],
    ["請問上車門牌幾號方便停車", "pardon", P],
    ["請問上車門牌是幾號", "pickup"],
    ["請問下車門牌幾號", "dropoff"],
    ["請問車門開哪邊", "entrance"],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected !== "request")
      assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    assert.ok(
      expected.split("/").includes(r.branch),
      i + ":" + q + " -> " + r.branch + " (" + (r.reason || r.status) + ")",
    );
    const m = auxRow(r.branch).media;
    assert.deepEqual(
      [r.status, r.transcoded_sha256],
      [m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("subject, trip-scope, driver-action, and ordinal passenger verification stop unsupported place and timing asks", async (t) => {
  const P = "请问您从哪里上车";
  const D = "请问您要去哪里";
  const T = "请问您几点出发";
  const N = "请问几位乘客";
  const X = "pardon/correct";
  const cases = [
    // Verbatim Codex PR #4923 30-case probe (6cfa0ca86a)
    [P, "pickup"],
    [D, "dropoff"],
    [T, "timing"],
    ["请问第二位乘客从哪里上车", X],
    ["请问第二位乘客要去哪里", X],
    ["请问您上次从哪里上车", X],
    ["请问您上次去哪里", X],
    ["请问您回程从哪里上车", X],
    ["请问您回程要去哪里", X],
    ["请问司机从哪里出发", X],
    ["请问司机几点出发", X],
    ["请问您现在走到哪里", X],
    ["请问司机要到哪里接您", "pickup"],
    ["请问您希望司机几点来接您", "timing"],
    ["请问您从哪里打来的", "contact/pardon"],
    ["請問第二位乘客從哪裡上車", X, N],
    ["請問第二位乘客要去哪裡", X, N, D],
    ["請問您上次從哪裡上車", X, P, P, P],
    ["請問您回程要去哪裡", X, D, D, D],
    ["請問司機幾點出發", X, T, T, T],
    ["請問您這次從哪裡上車", "pickup"],
    ["請問您這次要去哪裡", "dropoff"],
    ["請問您回程幾點出發", X],
    ["請問您上次幾位乘客", X],
    ["請問您現在到哪裡下車", "dropoff"],
    ["請問您從哪裡到哪裡", "route"],
    ["一位乘客對嗎", "affirm", N],
    ["兩位乘客對嗎", "correct", N],
    ["請再說一次", "pardon", N],
    ["請再說一次完整需求", "request", N],
    // Adjacent unsupported subjects (ordinal == 1, other passenger, friend, colleague, timing/non-WH)
    ["請問第一位乘客從哪裡上車", "pardon"],
    ["請問另一位乘客要去哪裡", "pardon"],
    ["請問朋友從哪裡上車", "pardon"],
    ["請問同事要去哪裡", "pardon"],
    ["請問第二位乘客幾點出發", "correct"],
    ["請問第2位乘客要去哪裡", "correct"],
    ["請問第三個人從哪裡上車", "correct"],
    ["請問第二位乘客上車地址是什麼", "correct"],
    // Adjacent unsupported trip scopes (next/return/past, non-WH, joint-route, mixed)
    ["請問您下次從哪裡上車", "pardon"],
    ["請問您返程要去哪裡", "pardon"],
    ["請問您回程上車地址是什麼", "pardon"],
    ["請問您上次的目的地是什麼", "pardon"],
    ["請問您回程的上下車地點在哪裡", "pardon"],
    ["請問您從哪裡上車回程要去哪裡", "pardon"],
    ["請問您回程要從哪裡去南港軟體園區二期", "pardon"],
    // Driver non-pickup vs driver-serves-passenger positives (WH, timing, polar)
    ["請問司機在哪裡出發", "pardon"],
    ["請問司機從哪裡過來", "pardon"],
    ["請問司機什麼時候出發", "pardon"],
    ["請問司機幾點出發來接您", "pardon"],
    ["請問司機從松壽路二十號出發對嗎", "pardon"],
    ["請問司機要去南港軟體園區二期對嗎", "pardon"],
    ["請問司機出發地址是什麼", "pardon"],
    ["請問司機幾點來接您", "timing"],
    ["請問您要去南港，請問您希望司機幾點來接您", "timing"],
    ["請問司機要到哪裡讓您上車", "pickup"],
    ["請問司機要在南港軟體園區二期讓您下車對嗎", "dropoff"],
    // Non-taxi actions & trailing unverified predicates
    ["請問您現在走到哪裡", "pardon"],
    ["請問您現在走去哪裡", "pardon"],
    ["請問您騎車到哪裡", "pardon"],
    ["請問您搭捷運到哪裡", "pardon/correct"],
    ["請問您從哪裡搭車去南港軟體園區二期需要幫忙", "pardon"],
    // Valid current-trip & joint-route WH positives preserved
    ["請問您的上下車地點在哪裡", "route"],
    ["請問您這次從哪裡上車", "pickup"],
    ["請問您這次要去哪裡", "dropoff"],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected !== "request")
      assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    assert.ok(
      expected.split("/").includes(r.branch),
      i + ":" + q + " -> " + r.branch + " (" + (r.reason || r.status) + ")",
    );
    const m = auxRow(r.branch).media;
    assert.deepEqual(
      [r.status, r.transcoded_sha256],
      [m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("driver origin with pickup purpose, passenger pickup-other, and standalone agent subject never substitute B01 facts or affirm", async (t) => {
  const P = "请问您从哪里上车";
  const D = "请问您要去哪里";
  const T = "请问您几点出发";
  const N = "请问几位乘客";
  const X = "pardon/correct";
  const Q = "请问司机从哪里过来接您";
  const cases = [
    // Verbatim Codex PR #4923 28-row probe (e9361ca133)
    [Q, X],
    ["请问司机从哪个区过来接您", X],
    ["请问司机从哪条路过来接您", X],
    ["请问司机从哪里来接您", X],
    ["请问您要去哪里接人", X],
    ["请问您要去哪里接乘客", X],
    ["请问司机要到哪里接您", "pickup"],
    [P, "pickup"],
    [D, "dropoff"],
    ["请问司机从哪里过来", X],
    ["請問司機從哪裡過來接您", X, P],
    [Q, X, P, P, P],
    ["請問您要先到哪裡接人", X, D],
    ["請問您幾點去接客", X],
    ["請問您幾點去載客", X, T, T, T],
    ["您在松壽路二十號接客對嗎", X, P],
    ["我現在出發對嗎", X, T],
    ["我去南港軟體園區二期對嗎", X, D],
    ["您在松壽路二十號上車對嗎", "affirm", P],
    ["您現在出發對嗎", "affirm", T],
    ["您去南港軟體園區二期對嗎", "affirm", D],
    ["請問司機在哪裡接您上車", "pickup"],
    ["請問您希望司機幾點來接您", "timing"],
    ["請問您要到哪裡等司機來接您", "pickup"],
    ["請問司機要載您到哪裡", "dropoff"],
    ["請問司機從哪裡出發", X],
    ["請再說一次", "pardon", P],
    ["請再說一次完整需求", "request", P],
    // Adjacent driver-origin negatives
    ["請問司機由哪裡過來接您", X],
    ["請問司機哪裡過來接您", X],
    ["請問司機哪裡來接您", X],
    ["請問您希望司機從哪裡過來接您", X],
    ["請問從哪裡過來接您", X],
    ["請問師傅從哪裡來接您", X],
    ["請問司機從松壽路二十號過來接您對嗎", X],
    ["請問司機從哪裡接您", X],
    // Adjacent passenger-picks-up-others negatives
    ["請問您要去哪裡接客", X],
    ["請問您要去哪裡載客", X],
    ["請問您在哪裡接人", X],
    ["請問您從哪裡接人", X],
    ["請問您幾點接客", X],
    ["請問您幾點去接人", X],
    ["請問幾點去接客", X],
    ["請問您要載乘客到哪裡", X],
    ["請問您的接客地點在哪裡", X],
    ["請問您接客是在哪裡", X],
    ["您在松壽路二十號接客對嗎", X],
    ["您在松壽路二十號接乘客對嗎", X, P],
    ["請問您要到哪裡讓乘客下車", X],
    ["您在南港軟體園區二期讓乘客下車對嗎", X, D],
    // Adjacent standalone 我 / 我們 agent subject negatives
    ["我現在出發對嗎", X],
    ["我去南港軟體園區二期對嗎", X],
    ["我在松壽路二十號上車對嗎", X],
    ["我在松壽路二十號上車對嗎", X, P],
    ["我從松壽路二十號出發對嗎", X, P],
    ["我是一位乘客對嗎", X, N],
    ["我們現在出發對嗎", X],
    ["我們去南港軟體園區二期對嗎", X],
    ["請確認我現在出發對嗎", X],
    ["我跟您確認，我去南港軟體園區二期對嗎", X],
    // Adjacent positives preserved
    ["我跟您確認一下，您在松壽路二十號上車對嗎", "affirm", P],
    ["我幫您核對一下，您現在出發對嗎", "affirm", T],
    ["這邊幫您確認一下，您去南港軟體園區二期對嗎", "affirm", D],
    ["請問幾點來接您", "timing"],
    ["請問要到哪裡接您", "pickup"],
    ["請問司機要到哪裡接您", "pickup"],
    ["請問司機在哪裡接您上車", "pickup"],
    ["請問司機要載您到哪裡", "dropoff"],
    ["請問您要到哪裡等司機來接您", "pickup"],
    ["請問您希望司機幾點來接您", "timing"],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected !== "request")
      assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    assert.ok(
      expected.split("/").includes(r.branch),
      i + ":" + q + " -> " + r.branch + " (" + (r.reason || r.status) + ")",
    );
    const m = auxRow(r.branch).media;
    assert.deepEqual(
      [r.status, r.transcoded_sha256],
      [m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("stated pickup prefix roles and driver ETA predictions never substitute B01 dropoff or timing", async (t) => {
  const P = "请问您从哪里上车";
  const D = "请问您要去哪里";
  const T = "请问您几点出发";
  const X = "pardon/correct";
  const Q = "请问您接到乘客后要去哪里";
  const cases = [
    // Verbatim Codex PR #4923 28-row probe (c40c3923b5)
    [Q, X],
    ["请问您接到乘客之后要去哪里", X],
    ["请问您接到乘客后要开往哪里", X],
    ["请问您接到乘客后目的地是哪里", X],
    ["请问您接到乘客后要去什么地方", X],
    ["请问您接到乘客后要到哪里", X],
    ["请问您要去哪里接乘客", X],
    ["请问您上车后要去哪里", "dropoff"],
    ["请问接到您后要去哪里", "dropoff"],
    [D, "dropoff"],
    ["請問您接到乘客後要去哪裡", X, P],
    [Q, X, D, D, D],
    ["請問您接到乘客後下車地址在哪裡", X, D],
    ["請問您接到乘客後目的地是什麼", X],
    ["請問您接到乘客後要去哪個區", X],
    ["請問您接到乘客後要去哪一條路", X],
    ["請問您接到乘客後要到哪裡接人", X],
    ["請問您上車後目的地是哪裡", "dropoff"],
    ["請問司機要載您到哪裡", "dropoff"],
    ["請問您上車後要去什麼地方", "dropoff"],
    ["您去南港軟體園區二期對嗎", "affirm", D],
    ["請再說一次", "pardon", D],
    ["請再說一次完整需求", "request", D],
    ["請問司機預計幾點會來接您", X],
    ["請問司機最晚幾點會來接您", X, T, T, T],
    ["請問司機預計幾點會到", X],
    ["請問您希望司機幾點來接您", "timing"],
    ["請問您預計幾點出發", "timing"],
    // Adjacent stated-pickup-prefix & object-role negatives
    ["請問接到乘客後要去哪裡", X],
    ["請問您接到人後要去哪裡", X],
    ["請問您接到您後要去哪裡", X],
    ["請問您要去哪裡接一下", X],
    ["請問您要到哪裡讓司機接乘客", X],
    ["請問您要讓司機載乘客到哪裡", X],
    ["請問您希望司機幾點來接乘客", X],
    ["請問司機要在松壽路二十號接乘客對嗎", X],
    // Adjacent driver/service ETA timing negatives
    ["請問司機預計幾點來接您", X],
    ["請問司機最晚幾點來接您", X],
    ["請問司機幾點會來接您", X],
    ["請問司機大概幾點來接您", X],
    ["請問司機能幾點來接您", X],
    ["請問司機幾點可以來接您", X],
    ["請問司機幾點前會來接您", X],
    ["請問預計幾點會來接您", X],
    ["請問最晚幾點會來接您", X],
    ["請問幾點會來接您", X],
    ["請問預計幾點會派車", X],
    ["請問司機預計幾點派車", X],
    ["請問派車時間最晚是幾點", X],
    ["請問您幾點來接您", X],
    // Adjacent positives preserved
    ["請問您上車後要去哪裡", "dropoff"],
    ["請問您上車後目的地是什麼", "dropoff"],
    ["請問接到您後要去哪裡", "dropoff"],
    ["請問接到您之後要去哪裡", "dropoff"],
    ["請問接到您後目的地是哪裡", "dropoff"],
    ["請問接到您後目的地是什麼", "dropoff"],
    ["請問司機接到您後要載您到哪裡", "dropoff"],
    ["請問司機幾點來接您", "timing"],
    ["請問幾點來接您", "timing"],
    ["請問您希望幾點來接您", "timing"],
    ["請問您希望司機幾點來接您", "timing"],
    ["請問您預計幾點出發", "timing"],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected !== "request")
      assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    assert.ok(
      expected.split("/").includes(r.branch),
      i + ":" + q + " -> " + r.branch + " (" + (r.reason || r.status) + ")",
    );
    const m = auxRow(r.branch).media;
    assert.deepEqual(
      [r.status, r.transcoded_sha256],
      [m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("whole-turn trip scope and complete B01-compatible agent remarks and acknowledged stops prevent cross-trip playback", async (t) => {
  const P = "请问您从哪里上车";
  const D = "请问您要去哪里";
  const T = "请问您几点出发";
  const N = "请问几位乘客";
  const A = "我帮您安排回程";
  const B = "我帮您叫车";
  const X = "pardon/correct";
  const cases = [
    // Verbatim Codex PR #4923 44-row probe (bf4642279a)
    [A + P, X],
    [A + D, X],
    [A + T, X],
    [A + N, X],
    ["我帮您安排回程的车" + P, X],
    ["我帮您安排回程的车" + D, X],
    ["我帮您安排下一趟车" + D, X],
    ["我帮您预约明早的车" + T, X],
    ["我帮您安排另一位乘客的车" + P, X],
    [P + A, X],
    [D + A, X],
    [B + P, "pickup"],
    [B + D, "dropoff"],
    [B + T, "timing"],
    [B + N, "party"],
    ["请问您接到乘客后要去哪里", X],
    ["请问您上车后要去哪里", "dropoff"],
    ["请问您回程要去哪里", X],
    ["我幫您安排回程，請問您從哪裡上車", X, P],
    ["我幫您安排回程\n請問您要去哪裡", X, D],
    [A + P, X, P, P, P],
    [A + D, X, D, D, D],
    [A + T, X, T, T, T],
    [A + N, X, N, N, N],
    ["請問您幾點出發，我幫您安排回程", X],
    ["請問幾位乘客，我幫您安排回程", X],
    ["請問您要去哪裡我直接幫您叫車", "dropoff"],
    ["請問您要去哪裡司機會來接您", "dropoff"],
    ["請問您回程從哪裡上車", X],
    ["請問您回程幾點出發", X],
    ["請問您回程幾位乘客", X],
    ["請再說一次", "pardon", D],
    ["請再說一次完整需求", "request", D],
    ["一位乘客對嗎", "affirm", N],
    ["請問司機預計幾點會來接您", X],
    ["請問您希望司機幾點來接您", "timing"],
    ["我已經記下您回程的上車地點了" + D, X],
    ["我已經記下您回程的目的地了" + P, X],
    ["我已經記下您回程的目的地了" + N, X],
    ["我已經記下您回程的目的地了" + T, X],
    ["我知道您這次的上車地點了" + D, "dropoff"],
    ["我知道您的目的地了" + P, "pickup"],
    [A + "請問您一個人嗎", X],
    [A + "請問您的上車地址是什麼", X],
    // Novel out-of-scope agent remarks not in denylist (whole-clause allowlist)
    ["我幫您安排共乘，請問您要去哪裡", "pardon"],
    ["我幫您安排包車請問您從哪裡上車", "pardon"],
    ["請問您要去哪裡我幫您安排共乘", "pardon"],
    ["請問您的上車地址是什麼我幫您安排共乘", "pardon"],
    ["請問您幾點出發我幫您安排共乘", "pardon"],
    ["司機會去接另一位乘客，請問您要去哪裡", "pardon"],
    ["我幫您叫兩台車請問您從哪裡上車", "correct"],
    ["我幫您預約一台車請問您要去哪裡", "correct"],
    ["請問您要去南港軟體園區二期我幫您安排共乘對嗎", "pardon"],
    // Out-of-scope acknowledged stop clauses (denylisted and novel)
    ["我已經記下您下一趟的上車地點了請問您要去哪裡", "pardon"],
    ["我已經記下您明早的目的地了請問您從哪裡上車", "correct"],
    ["我已經記下另一位乘客的目的地了請問您從哪裡上車", "pardon"],
    ["我已經記下您共乘的目的地了請問您從哪裡上車", "pardon"],
    ["您回程的上車地點我已經記下來了，請問您要去哪裡", "pardon"],
    // Multi-turn affirm guards with out-of-scope agent remarks
    ["我幫您安排回程，一位乘客對嗎", "pardon", N],
    ["我幫您安排共乘，一位乘客對嗎", "pardon", N],
    // Valid B01-compatible positives preserved
    ["我幫您安排這趟叫車，請問您要去哪裡", "dropoff"],
    ["我幫您安排，請問您從哪裡上車", "pickup"],
    ["我已經記下您這次的目的地了，請問您從哪裡上車", "pickup"],
    ["您的上車地點松壽路二十號我已經記下來了，請問您要去哪裡", "dropoff"],
  ];

  for (const [i, [q, expected, ...prev]] of cases.entries()) {
    const s = await open(t, false);
    for (const f of prev) {
      s.heard = f;
      const p = await s.reply();
      assert.equal(p.status, "would_play", i + ":" + f);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    assert.equal(s.pins, 0, i + ":" + q);
    assert.notEqual(r.transcoded_sha256, confirm.sha256, i + ":" + q);
    if (expected !== "request")
      assert.notEqual(r.transcoded_sha256, request.sha256, i + ":" + q);
    assert.ok(
      expected.split("/").includes(r.branch),
      i + ":" + q + " -> " + r.branch + " (" + (r.reason || r.status) + ")",
    );
    const m = auxRow(r.branch).media;
    assert.deepEqual(
      [r.status, r.transcoded_sha256],
      [m ? "would_play" : "blocked", m?.transcoded_sha256],
      i + ":" + q,
    );
    if (!m) assert.equal(r.reason, "missing_branch_audio", i + ":" + q);
  }
});

test("B01 known fields, polite passenger subjects, service scope and Vosk ambiguity cannot trigger unrelated audio or agreement", async (t) => {
  const P = "請問您從哪裡上車",
    D = "請問您要去哪裡",
    T = "請問您幾點出發",
    N = "請問幾位乘客";

  const known = "我已經確認您的上車地址了";
  const rows = [
    // Positive knowledge is not a request. Only an actual question can select audio.
    ["我知道您的上車地點", "pardon"],
    ["我知道您的目的地", "pardon", D, D, D],
    ["我知道您的上車地點，" + D, "dropoff"],
    ["我知道您的目的地，" + P, "pickup"],
    ["我知道您的目的地，" + T, "timing"],
    ["我知道您這次的上車地點，" + N, "party"],
    ["我知道您要去哪裡", "pardon"],
    ["我知道您從哪裡上車", "pardon"],
    ["我知道您幾點出發", "pardon"],
    ["我知道幾位乘客", "pardon"],
    ["我知道乘客人數，" + D, "dropoff"],
    ["我知道您的出發時間，" + P, "pickup"],
    ["我知道您回程的上車地點，" + D, "pardon"],
    ["我知道您的上車地點是南港了，" + D, "correct"],
    ["我已经记下您的目的地了请问您从哪里上车", "pickup"],
    ["我不知道您的目的地", "dropoff"],
    ["我想知道您的上車地點", "pickup"],
    [known, "pardon"],
    ["我已經確認您的目的地", "pardon"],
    ["我已經確認您這次的出發時間了", "pardon"],
    ["我已經確認您的乘客人數了", "pardon"],
    [known + D, "dropoff", D],
    [known + T, "timing", T],
    [known + N, "party", N],
    ["我已經確認您的目的地了" + P, "pickup", P],
    [known + "您去南港軟體園區二期對嗎", "pardon", D],
    ["請確認", "repeat"],
    // Keep the passenger subject even when the question starts with 請 or 麻煩.
    ["麻煩您要到哪裡接一下", "pardon"],
    ["請您到哪裡接一下", "pardon", P, P, P],
    ["麻烦你到哪里接一下", "pardon"],
    ["請問您要到哪裡接一下", "pardon"],
    ["請您接到您後要去哪裡", "pardon"],
    ["麻煩您到哪裡接您", "pardon"],
    ["請您現在接您對嗎", "pardon", T],
    ["請您送到南港軟體園區二期對嗎", "pardon", D],
    ["請您在松壽路二十號接您對嗎", "pardon", P],
    ["請問要到哪裡接一下", "pickup"],
    ["麻煩您告訴我上車地點", "pickup"],
    ["請您告訴我在哪裡接您", "pickup"],
    ["麻煩您從哪裡上車", "pickup"],
    ["請您告訴我目的地", "dropoff"],
    ["請您在松壽路二十號上車對嗎", "affirm", P],
    // Check the service, repeat scope and synthetic Vosk transcripts as whole turns.
    ["我幫您叫專車，" + D, "needs"],
    ["我帮您安排专车请问您几点出发", "needs"],
    ["我幫您叫計程車，" + P, "pickup"],
    ["我幫您叫車，" + D, "dropoff"],
    ["請問您要去哪裡司機會來接您", "dropoff"],
    ["請完整重述這次的叫車需求", "request"],
    ["請完整重述上車地址", "pardon"],
    ["請完整重述回程的訂單", "pardon"],
    ["請再說一次", "pardon"],
    ["請再說一次完整需求", "request"],
    ["請再說一次", "pardon", "請再說一次完整需求"],
    ["請再說一次", "pardon", D],
    ["請再說一次完整需求", "request", D],
    ["我 帮 您 轿车 请问 您 从 哪里 上车", "pardon"],
    ["我 帮 您 轿车 请问 您 要 去哪里", "pardon"],
    ["我帮您叫车请问您从哪里上车", "pickup"],
    ["我帮您叫车请问您要去哪里", "dropoff"],
  ];
  await checkB01Questions(t, rows);
});

test("B01 never lends the booked ride to an additional vehicle, stop or passenger", async (t) => {
  const pickupAsk = "请问您从哪里上车";
  const dropoffAsk = "请问您要去哪里";
  const timingAsk = "请问您几点出发";
  const partyAsk = "请问几位乘客";
  const extraCar = "我帮您再安排一辆车";
  const secondStop = "请问您要先去哪里再去哪里";
  const extraRiders = "一位乘客还有几位要上车";

  for (const ask of [pickupAsk, dropoffAsk, timingAsk, partyAsk]) {
    await checkB01Questions(t, [
      [extraCar + ask, "pardon", ask, ask, ask],
      ["我再帮您叫一辆车" + ask, "pardon"],
      [ask + extraCar, "pardon"],
    ]);
  }
  await checkB01Questions(t, [
    ["我帮您再叫一辆车" + dropoffAsk, "pardon"],
    ["我幫您再派一台車\n" + timingAsk, "pardon"],
    ["我再替您安排一部計程車，" + partyAsk, "pardon"],
    ["我幫您再處理一輛車" + dropoffAsk, "pardon"],
    ["我再幫您媒合司機" + pickupAsk, "pardon"],
    ["我再幫您聯絡司機" + dropoffAsk, "contact"],
    ["我帮您叫一辆车，我再帮您叫一辆车，" + dropoffAsk, "correct"],
    ["我幫您叫一台車，我幫您派一輛車，" + pickupAsk, "correct"],
    [secondStop, "pardon", dropoffAsk, dropoffAsk, dropoffAsk],
    ["请问您先在哪里下车再在哪里下车", "pardon"],
    ["请问您先从哪里上车再从哪里上车", "pardon"],
    ["请问您先去哪里然后去哪里", "pardon"],
    ["請問從哪裡到哪裡再到哪裡", "pardon"],
    ["您要去南港軟體園區二期，再去哪裡", "pardon", dropoffAsk],
    ["上車地點是松壽路二十號，還有哪裡要上車", "pardon", pickupAsk],
    ["我知道您的目的地了，再去哪裡", "pardon"],
    ["還有哪裡要上車", "pardon"],
    ["我知道您的上車地點了，還有請問您從哪裡上車", "pardon"],
    [extraRiders, "pardon", partyAsk, partyAsk, partyAsk],
    ["一位乘客还有一位乘客对吗", "correct"],
    ["您一个人还有几位乘客", "pardon"],
    ["还有几位乘客要上车", "pardon"],
    ["另外还有几位乘客", "pardon"],
    ["還有您這邊幾位", "pardon"],
    ["還有乘客總共幾位", "pardon"],
    ["您一位，另外還有幾位乘客", "pardon", partyAsk],
    ["除了您還有幾位乘客", "pardon"],
    ["還有一位乘客，" + dropoffAsk, "pardon"],
    ["一位乘客，還有一名乘客，" + pickupAsk, "correct"],
    // A new question, one origin plus one destination, or a request to repeat.
    ["我帮您叫车" + pickupAsk, "pickup"],
    ["我帮您叫一辆车" + dropoffAsk, "dropoff"],
    ["另外" + pickupAsk, "pickup"],
    ["再請問您要去哪裡", "dropoff"],
    ["另外" + partyAsk, "party"],
    ["您一位，另外" + pickupAsk, "pickup"],
    ["我再幫您確認一下，您現在出發對嗎", "affirm", timingAsk],
    ["請問您從哪裡上車再到哪裡下車", "route"],
    ["請問您要在哪裡上車，然後要去哪裡", "route"],
    ["您上車後再去哪裡", "dropoff"],
    ["請再說一次", "pardon"],
    ["請再說一次完整需求", "request", dropoffAsk],
  ]);
});

async function checkB01Questions(t, rows) {
  for (const [q, expected, ...prior] of rows) {
    const s = await open(t, false);
    for (const earlier of prior) {
      s.heard = earlier;
      const p = await s.reply();
      assert.equal(p.status, "would_play", earlier);
      s.receive(false, wav, p.transcoded_sha256);
    }
    s.heard = q;
    const r = await s.reply();
    const media = auxRow(expected).media;
    assert.deepEqual(
      [r.branch, r.status, r.transcoded_sha256, r.reason],
      [
        expected,
        media ? "would_play" : "blocked",
        media?.transcoded_sha256,
        media ? undefined : "missing_branch_audio",
      ],
      q,
    );
    assert.deepEqual(
      [s.pins, s.exchanges.length, s.plays.length],
      [0, 0, 0],
      q,
    );
  }
}

test("unresolved Vosk vehicle wording exhausts only the clarification limit, never the requested fields", async (t) => {
  const s = await open(t, false);
  for (const heard of [
    "我 帮 您 轿车 请问 您 从 哪里 上车",
    "我 帮 您 轿车 请问 您 要 去哪里",
  ]) {
    s.heard = heard;
    const r = await s.reply();
    assert.equal(r.transcoded_sha256, auxRow("pardon").media.transcoded_sha256);
    s.receive(false, wav, r.transcoded_sha256);
  }
  s.heard = "我帮您叫车请问您要去哪里";
  const recovered = await s.reply();
  assert.equal(
    recovered.transcoded_sha256,
    auxRow("dropoff").media.transcoded_sha256,
  );
  s.receive(false, wav, recovered.transcoded_sha256);
  s.heard = "我 帮 您 轿车 请问 您 要 去哪里";
  const stopped = await s.reply();
  assert.deepEqual(
    [stopped.status, stopped.reason, stopped.transcoded_sha256],
    ["blocked", "branch_limit", undefined],
  );
  assert.equal((await s.reply()).reason, "stopped");
  assert.deepEqual([s.pins, s.exchanges.length, s.plays.length], [0, 0, 0]);
});

test("explicit refusal, correction, unclear or affirm intent cannot select B01 consent", async (t) => {
  for (const answer of [
    "reject",
    "correct",
    "unclear",
    undefined,
    "yes",
    "affirm",
  ]) {
    const s = await open(t);
    s.answer = answer;
    const row = await s.reply();
    assert.equal(
      row.branch,
      ["reject", "correct"].includes(answer) ? answer : "unclear",
    );
    if (answer === "reject") {
      assert.equal(row.source_turn_id, "utt_c12_01");
      assert.equal(row.origin, "original_case_turn");
      assert.equal(row.transcoded_sha256, rejection.transcoded.sha256);
    } else if (answer === "correct") {
      assert.equal(row.status, "blocked");
      assert.equal(row.reason, "missing_branch_audio");
      assert.equal(row.transcoded_sha256, undefined);
    } else {
      assert.equal(row.status, "would_play");
      assert.equal(row.origin, "b01_auxiliary_response");
      assert.equal(
        row.transcoded_sha256,
        auxRow("unclear").media.transcoded_sha256,
      );
    }
    assert.notEqual(row.transcoded_sha256, confirm.sha256);
  }
});

test("auxiliary follow-up validates played sha and allows subsequent confirmed readback", async (t) => {
  const s = await open(t, false);
  s.heard = "請問幾位乘客";
  const first = await s.reply();
  assert.equal(first.status, "would_play");
  assert.equal(first.branch, "party");

  // Wrong played SHA after auxiliary turn stops with incomplete_playback.
  const bad = await open(t, false);
  bad.heard = "請問幾位乘客";
  await bad.reply();
  bad.receive(false, wav, request.sha256);
  assert.equal((await bad.reply()).reason, "incomplete_playback");

  // Matching played SHA lets the dialogue proceed to a valid armed readback and confirm.
  s.receive(true, wav, first.transcoded_sha256);
  s.pinned.armedAtInputEpoch = s.slot.input_epoch;
  s.heard =
    "即时叫车 上车 示例市信义区松寿路二十号 下车 示例市南港区园区街三号 乘客一位 预估费率依跳表计费 请问正确吗";
  const confirmed = await s.reply();
  assert.equal(confirmed.status, "would_play");
  assert.equal(confirmed.branch, "confirm");
  assert.equal(confirmed.origin, "original_case_turn");
  assert.equal(confirmed.transcoded_sha256, confirm.sha256);
  assert.equal(s.pins, 1);
  assert.doesNotMatch(
    JSON.stringify(s.evidence()),
    /private|@compose|松壽|即时|南港|heard-|\.wav/,
  );
});

for (const [name, change, reason] of [
  ["duplicate ACK", (s) => s.exchanges.push(s.playback.ack), "unbound_call"],
  ["ACK before presentation", (s) => s.exchanges.reverse(), "unbound_call"],
  [
    "rejected tool",
    (s) => (s.exchanges[0].data.outcome = "rejected"),
    "unbound_call",
  ],
  [
    "wrong context",
    (s) => (s.exchanges[0].context.voiceSessionId = "other"),
    "unbound_call",
  ],
  [
    "replacement during ASR",
    (s) => (s.duringRecognition = () => s.exchanges.push(s.exchanges[0])),
    "turn_changed",
  ],
  [
    "intent change during ASR",
    (s) => (s.duringRecognition = () => (s.answer = "reject")),
    "turn_changed",
  ],
  ["wrong SIP dialog", (s) => (s.frames[0].callId = "other"), "unbound_call"],
  [
    "another call heard it",
    (s) => (s.playback.callId = "other"),
    "unbound_call",
  ],
  [
    "another session",
    (s) => (s.slot.voice_session_id = "other"),
    "unbound_session",
  ],
  ["another DB call", (s) => (s.slot.call_id = "other"), "unbound_session"],
  ["handoff", (s) => (s.slot.handoff_queued = true), "unbound_session"],
  ["old input epoch", (s) => s.slot.input_epoch++, "unbound_session"],
  [
    "wrong request clip",
    (s) => (s.frames.at(-3).sha256 = confirm.sha256),
    "incomplete_playback",
  ],
  [
    "speech snapshot",
    (s) => (s.frames.at(-1).type = "speech_heard"),
    "incomplete_playback",
  ],
  ["not drained", (s) => (s.playback.drained = false), "unbound_call"],
  ["barge-in", (s) => (s.playback.interrupted = true), "unbound_call"],
  [
    "partial playback",
    (s) => (s.playback.phase = "playing"),
    "incomplete_playback",
  ],
  [
    "speech before presentation",
    (s) => (s.playback.presentedAtMs = s.playback.startedAtMs + 1),
    "unbound_playback",
  ],
  [
    "early ACK",
    (s) => (s.playback.armedAtMs = s.playback.atMs - 1),
    "unbound_playback",
  ],
  [
    "wrong WAV",
    (s) =>
      (s.frames.at(-1).audio.sha256 = s.playback.audioSha256 = "0".repeat(64)),
    "invalid_audio",
  ],
  [
    "missing frames",
    (s) => (s.frames.at(-1).audio.duration_ms += 20),
    "invalid_audio",
  ],
  [
    "truncated WAV",
    (s) => writeFileSync(s.frames.at(-1).audio.path, wav.subarray(0, 50)),
    "invalid_audio",
  ],
  ["empty ASR", (s) => (s.heard = "  "), "asr_empty"],
  [
    "ASR failure",
    (s) =>
      (s.duringRecognition = () => {
        throw Error("private");
      }),
    "recognition_error",
  ],
  [
    "missing word",
    (s) => (s.heard = script.replace("松壽", "松")),
    "readback_mismatch",
  ],
  [
    "truncated speech",
    (s) => (s.heard = script.slice(0, -3)),
    "readback_mismatch",
  ],
  ["negation", (s) => (s.heard = "不要" + script), "readback_mismatch"],
  ["other playback", (s) => (s.pinned.playbackId = "other"), "stale_proposal"],
  ["superseded", (s) => (s.slot.active_confirmation_id = "other"), "no_branch"],
  ["ack not armed", (s) => (s.playback.ack.data.armed = false), "no_branch"],
  [
    "earlier generation",
    (s) => (s.playback.ack.data.playbackGeneration = 1),
    "no_branch",
  ],
  [
    "earlier sequence",
    (s) => s.playback.ack.data.playbackSequence--,
    "no_branch",
  ],
  [
    "other ACK session",
    (s) => (s.playback.ack.session_id = "other"),
    "unbound_call",
  ],
  [
    "other proposal",
    (s) => (s.playback.present.proposal_ref = "other"),
    "stale_proposal",
  ],
  [
    "old version",
    (s) => s.playback.present.proposal_version--,
    "stale_proposal",
  ],
  [
    "changed payload",
    (s) => (s.proposal.payload.passengerCount = 2),
    "wrong_booking",
  ],
  [
    "unexpected luggage",
    (s) => (s.proposal.payload.luggageCount = 1),
    "wrong_booking",
  ],
  [
    "unexpected conditions",
    (s) => s.proposal.payload.requiredCapabilities.push("wheelchair"),
    "wrong_booking",
  ],
  [
    "scheduled",
    (s) => (s.proposal.payload.timing.mode = "scheduled"),
    "wrong_booking",
  ],
  [
    "wrong pickup with shared ID",
    (s) =>
      (s.proposal.payload.pickupLocation.address.address =
        "桃園市中壢區中山路100號"),
    "wrong_booking",
  ],
  [
    "wrong dropoff with shared ID",
    (s) =>
      (s.proposal.payload.dropoffLocation.address.address =
        "桃園市中壢區中央路20號"),
    "wrong_booking",
  ],
  ["expired in DB", (s) => (s.slot.proposal_current = false), "stale_proposal"],
  [
    "expired since read",
    (s) =>
      (s.playback.present.expires_at = s.proposal.expiresAt =
        new Date(0).toISOString()),
    "expired_proposal",
  ],
  ["already decided", (s) => (s.slot.decision = "reject"), "stale_proposal"],
  [
    "updated during recognition",
    (s) => (s.duringRecognition = () => s.slot.session_version++),
    "turn_changed",
  ],
  [
    "more speech during pin",
    (s) =>
      (s.duringPin = () =>
        s.frames.push({ type: "speech_started", id: 2, atMs: s.now })),
    "turn_changed",
  ],
  [
    "interrupt during pin",
    (s) => (s.duringPin = () => (s.playback.interrupted = true)),
    "turn_changed",
  ],
  [
    "reject during pin",
    (s) => (s.duringPin = () => (s.answer = "reject")),
    "turn_changed",
  ],
  [
    "another proposal during pin",
    (s) => (s.duringPin = () => (s.slot.proposal_ref = "other")),
    "turn_changed",
  ],
  ["abort", (s) => (s.duringPin = () => s.abort.abort()), "turn_changed"],
])
  test("synthetic guard: " + name, async (t) => {
    const s = await open(t);
    change(s);
    const row = await s.reply();
    assert.equal(row.status, "blocked");
    assert.equal(row.reason, reason);
    assert.equal(row.transcoded_sha256, undefined);
    assert.equal((await s.reply()).reason, "stopped");
    assert.doesNotMatch(
      JSON.stringify(s.evidence()),
      /private|@compose|松壽|heard-|\.wav/,
    );
  });

test("even matching ASR and proposal text must satisfy the original case", async (t) => {
  for (const [from, to, reason] of [
    ["，預估費率依跳表計費", "", "missing_rate"],
    [pickup, "桃園市中壢區中山路100號", "readback_conditions"],
    [dropoff, "桃園市中壢區中央路20號", "readback_conditions"],
    ["1 位", "2 位", "readback_conditions"],
    ["即時", "預約", "readback_conditions"],
    ["請問正確嗎", "改為預約嗎", "readback_conditions"],
  ]) {
    const s = await open(t);
    s.heard =
      s.proposal.authoritativeReadback =
      s.playback.present.authoritative_readback =
        script.replace(from, to);
    const row = await s.reply();
    assert.equal(row.reason, reason);
    assert.equal(row.branch, "correct");
    assert.equal(s.pins, 0);
  }
});

test("a second follow-up is classified from its own audio after a full repeat", async (t) => {
  const s = await open(t, false);
  s.heard = "再說一次完整需求";
  assert.equal((await s.reply()).branch, "request");
  s.receive(false);
  s.heard = "請問幾位";
  const row = await s.reply();
  assert.equal(row.speech_id, 2);
  assert.equal(row.branch, "party");
  assert.equal(row.status, "would_play");
  assert.equal(row.origin, "b01_auxiliary_response");
  assert.equal(row.transcoded_sha256, auxRow("party").media.transcoded_sha256);
});

test("a refusal call cannot become an approval during the dialog", async (t) => {
  const s = fixture(t);
  s.answer = "reject";
  assert.equal((await s.reply()).branch, "request");
  s.receive();
  s.answer = "confirm";
  assert.equal((await s.reply()).reason, "changed_intent");
});

test("payload changed during the pin even though slot IDs stayed the same", async (t) => {
  const s = await open(t);
  s.duringPin = () => s.proposal.payload.passengerCount++;
  assert.equal((await s.reply()).reason, "stale_proposal");
});

test("DEV-31 retains an explicit refusal even when the formal readback lacks a rate", async (t) => {
  const s = await open(t);
  s.answer = "reject";
  s.heard =
    s.proposal.authoritativeReadback =
    s.playback.present.authoritative_readback =
      script.replace("，預估費率依跳表計費", "");
  const row = await s.reply();
  assert.equal(row.branch, "reject");
  if (rejection)
    assert.equal(row.transcoded_sha256, rejection.transcoded.sha256);
  else assert.equal(row.reason, "missing_branch_audio");
});

// Match isolated-wiring.loadProduct's loader. Only the Geo provider and
// repository are in memory. Both stops and the proposal go through the API.
function productSource(path) {
  const previous = process.env.TSX_TSCONFIG_PATH;
  try {
    process.env.TSX_TSCONFIG_PATH = fileURLToPath(
      new URL("../asterisk/isolated/tsconfig.json", import.meta.url),
    );
    const { require: load } = createRequire(import.meta.url)("tsx/cjs/api");
    return load(path, import.meta.filename);
  } finally {
    if (previous === undefined) delete process.env.TSX_TSCONFIG_PATH;
    else process.env.TSX_TSCONFIG_PATH = previous;
  }
}

const suite = "../../../unit/voice-readback-length-20261224/";
async function prepare(road, landmark, { catalog, over, clues } = {}) {
  const { trip } = productSource(suite + "fixture.ts");
  const { book, taxiCatalog } = productSource(suite + "offline-call.ts");
  const stops = trip(
    clues ?? (road ? { road_names: [road] } : undefined),
    landmark ? { landmark } : undefined,
    { pickup, dropoff },
  );
  stops.pickup.place.placeId = "audio-pickup";
  stops.dropoff.place.placeId = "audio-dropoff";
  const { result, readback, proposals } = await book(stops, over, {
    products: taxiCatalog(catalog),
  });
  return { result, payload: proposals[0]?.payload, readback };
}

const rate = "，預估費率依跳表計費";
/** The caller hears this text and answers. The proposal is as given. */
async function answerTo(t, { payload, readback, answer = "confirm" }) {
  const s = fixture(t);
  s.answer = answer;
  s.proposal.payload = payload;
  s.proposal.authoritativeReadback = readback;
  s.heard = readback.replace(/[（）：，。？\s]/gu, "");
  assert.equal((await s.reply()).branch, "request");
  s.receive();
  const row = await s.reply();
  assert.deepEqual(s.plays, []);
  return { row, pins: s.pins };
}

const road = "松壽路";
const landmark = "南港軟體園區二期";
for (const [name, street, place] of [
  ["plain", null, null],
  ["road", road, null],
  ["landmark", null, landmark],
  ["both", road, landmark],
]) {
  test("formal B01 proposal with " + name + " clues", async (t) => {
    const { result, payload, readback } = await prepare(street, place);
    assert.equal(result.outcome, "ok");
    // Exactly what the API said, with nothing added for the caller.
    assert.equal(readback.split(rate).length, 2);
    const confirmed = await answerTo(t, { payload, readback });
    assert.equal(confirmed.row.status, "would_play");
    assert.equal(confirmed.row.branch, "confirm");
    assert.equal(confirmed.row.transcoded_sha256, confirm.sha256);
    assert.equal(confirmed.row.script_sha256, digestBytes(readback));
    assert.equal(confirmed.pins, 1);

    const refused = await answerTo(t, { payload, readback, answer: "reject" });
    assert.equal(refused.row.branch, "reject");
    assert.equal(refused.row.source_turn_id, "utt_c12_01");
    assert.equal(refused.row.transcoded_sha256, rejection.transcoded.sha256);

    // The same proposal with only its fare removed.
    const silent = readback.replace(rate, "");
    const missing = await answerTo(t, { payload, readback: silent });
    assert.equal(missing.row.status, "blocked");
    assert.equal(missing.row.reason, "missing_rate");
    assert.equal(missing.row.transcoded_sha256, undefined);
    assert.equal(missing.pins, 0);
  });
}

for (const [name, options, reason] of [
  [
    "a fixed fare",
    { catalog: { defaultBillingMode: "fixed_fare" } },
    "missing_rate",
  ],
  [
    "a meter that may be replaced by a fixed fare",
    { catalog: { fixedFareAllowed: true } },
    "missing_rate",
  ],
  [
    "another product",
    { over: { product_preference: "credit_card_airport_transfer" } },
    "wrong_booking",
  ],
  [
    "a reservation",
    {
      over: {
        timing: {
          mode: "scheduled",
          pickup_at: new Date(Date.now() + 86_400_000).toISOString(),
          time_zone: "Asia/Taipei",
        },
      },
    },
    "wrong_booking",
  ],
])
  test("formal proposal for " + name + " is never confirmed", async (t) => {
    const { result, payload, readback } = await prepare(null, null, options);
    assert.equal(result.outcome, "ok");
    assert.doesNotMatch(readback, /費率|跳表|計費/u);
    const { row, pins } = await answerTo(t, { payload, readback });
    assert.equal(row.status, "blocked");
    assert.equal(row.reason, reason);
    assert.equal(pins, 0);
  });

// The API reads these conditions, and the B01 caller asked for none of them.
for (const [name, over, said] of [
  [
    "an instruction for the driver",
    { passenger_instructions: "請只停在北門，南門施工禁止停車" },
    "，接送指示：請只停在北門，南門施工禁止停車",
  ],
  [
    "luggage",
    { luggage_count: 2, luggage_size: "standard" },
    "，標準行李 2 件",
  ],
])
  test("formal proposal with " + name + " is never confirmed", async (t) => {
    const { result, payload, readback } = await prepare(null, null, { over });
    assert.equal(result.outcome, "ok");
    assert.ok(readback.includes("乘客 1 位" + said + rate));
    const wrong = await answerTo(t, { payload, readback });
    assert.equal(wrong.row.reason, "wrong_booking");
    assert.equal(wrong.pins, 0);

    // The words alone are enough to stop the caller.
    const plain = await prepare(null, null);
    const heard = await answerTo(t, { payload: plain.payload, readback });
    assert.equal(heard.row.reason, "readback_conditions");
    assert.equal(heard.pins, 0);
  });

test("a B01 proposal that states no luggage is the usual one", async (t) => {
  const { payload, readback } = await prepare(null, null, {
    over: { luggage_count: 0, luggage_size: "standard" },
  });
  assert.equal(readback, (await prepare(null, null)).readback);
  const { row, pins } = await answerTo(t, { payload, readback });
  assert.equal(row.status, "would_play");
  assert.equal(row.branch, "confirm");
  assert.equal(pins, 1);
});

test("a trip that cannot be read in time gives the caller nothing to answer", async () => {
  const { LONG } = productSource(suite + "fixture.ts");
  const { result, payload, readback } = await prepare(null, null, {
    clues: { mobility_constraints: [LONG.pickup] },
  });
  assert.equal(result.outcome, "needs_input");
  assert.equal(result.data.reason, "readback_too_long");
  assert.equal(payload, undefined);
  assert.equal(readback, "");
});

test("a contradictory road cannot be hidden by a normalized address", async (t) => {
  const { row, pins } = await answerTo(t, await prepare("中山路", landmark));
  assert.equal(row.reason, "wrong_booking");
  assert.equal(pins, 0);
});

// The isolated full-booking image includes espeak-ng, ffmpeg and Vosk.
// Use the UA's actual detector, with only the unused SIP classes stubbed.
function detectedWav(received, lead, middleOnly) {
  // Shift only the UA's 20 ms frames, leaving the RTP payloads intact.
  const input = lead
    ? Buffer.concat([
        Buffer.alloc(lead, 0xff),
        received,
        Buffer.alloc(160 - lead, 0xff),
      ])
    : received;
  const pcm = execFileSync(
    "python3",
    [
      "-B",
      "-c",
      `
import sys, types
sys.modules["pjsua2"] = types.SimpleNamespace(Call=object, AudioMediaPort=object)
from ua_caller import SpeechDetector, frames, ulaw_to_pcm
segments = []
def report(kind, at, **data):
    if kind == "speech_ended":
        segments.append(data["pcm"])
detector = SpeechDetector(report, False)
for i, frame in enumerate(frames(ulaw_to_pcm(sys.stdin.buffer.read()))):
    detector.frame(frame, i * 20000)
detector.finish((i + 1) * 20000)
assert len(segments) == 1
sys.stdout.buffer.write(segments[0])
`,
    ],
    {
      cwd: new URL("../scenario/", import.meta.url),
      input,
      timeout: 10000,
    },
  );
  // Keep a frame-aligned interior excerpt of the actual detected speech.
  if (middleOnly) {
    const trim = Math.floor(pcm.length / (4 * 320)) * 320;
    assert.ok(trim > 0);
    return encodeWavPcm16(pcm.subarray(trim, -trim));
  }
  return encodeWavPcm16(pcm);
}

if (existsSync("/usr/bin/espeak-ng") && existsSync("/usr/bin/ffmpeg")) {
  test("rendered B01 readback must reach the UA in full and belong to this proposal", async (t) => {
    const { wavToMuLawCarrierFrames } = productSource(
      "../../../../apps/voice-media-worker/src/server/native-booking-output.ts",
    );
    const render = async (text) =>
      Buffer.concat(wavToMuLawCarrierFrames(await renderReadback(text)));
    const { payload, readback: rated } = await prepare(road, landmark);
    assert.ok(rated.includes(rate));
    const wrong = rated.replace(pickup, "桃園市中壢區中山路100號");
    const full = await render(rated);
    const other = await render(wrong);
    // 160 bytes are 20 ms. The media worker refuses more than 30 s.
    const spokenMs = full.length / 8;
    t.diagnostic(JSON.stringify({ spokenMs }));
    assert.ok(spokenMs <= 30_000);
    for (const lead of [0, 40]) {
      for (const [text, rendered, received, reason, middleOnly = false] of [
        [rated, full, full, null],
        [
          rated,
          full,
          full.subarray(0, Math.floor(full.length / 320) * 160),
          "readback_mismatch",
        ],
        [wrong, other, other, "readback_conditions"],
        [rated, full, other, "readback_mismatch"],
        [rated, full, full, "readback_mismatch", true],
      ]) {
        const s = fixture(t, true);
        s.proposal.payload = payload;
        s.proposal.authoritativeReadback = text;
        assert.equal((await s.reply()).branch, "request");
        s.receive(true, detectedWav(received, lead, middleOnly));
        s.playback.readback = {
          playbackId: s.pinned.playbackId,
          scriptSha256: digestBytes(text),
          renderedPcmu: rendered,
          receivedPcmu: Buffer.from(received),
        };
        const row = await s.reply();
        t.diagnostic(JSON.stringify({ lead, middleOnly, ...row }));
        if (reason) {
          assert.equal(row.status, "blocked");
          assert.equal(row.reason, reason);
          assert.equal(s.plays.length, 1);
        } else {
          assert.equal(row.status, "sent");
          assert.equal(row.branch, "confirm");
          assert.equal(s.plays[1].turn_id, "utt_b01_02");
          assert.match(row.rendered_sha256, /^[a-f0-9]{64}$/);
          assert.equal(row.rendered_sha256, row.received_sha256);
          assert.equal(row.recognition_sha256, undefined);
        }
      }
    }
  });
}
