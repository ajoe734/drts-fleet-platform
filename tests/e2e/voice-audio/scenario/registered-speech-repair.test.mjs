import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  numberRulesArg,
  synthesisInput,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { sha256 } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import {
  inspectWav,
  transcodeWavToPcmu,
} from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { fixtureFor } from "../evidence/format.mjs";
import { TIMEOUT_VARIANT, loadTriggers } from "./audio-triggers.mjs";
import {
  checkTriggerUse,
  measurementPlan,
  usage,
  verifyOverlay,
  verifyRecording,
} from "./registered-speech-repair.mjs";
import {
  criterionSha256,
  judgeText,
  readCriteria,
} from "./speech-eligibility.mjs";
import { auditOutcome } from "./trigger-execution.mjs";

const plan = measurementPlan();
const criteria = readCriteria();
const original = (id) => plan.originals.find(({ turn }) => turn.turn_id === id);
const candidates = (id) =>
  plan.candidates.filter(({ turn }) => turn.turn_id === id);
const b01 = "utt_b01_01";
const g01 = "utt_g01_01";
const c12 = "utt_c12_01";
const shared = ["VA-H09", "VA-R09", "VA-S05", TIMEOUT_VARIANT];

test("each new take preserves the official caller, script, criterion and number rules", () => {
  const repairs = plan.originals.filter(({ turn }) => turn.turn_id !== g01);
  assert.equal(repairs.length, 12);
  assert.equal(candidates(g01).length, 0);
  assert.equal(plan.candidates.length, 27);
  assert.equal(
    new Set(plan.candidates.map((x) => x.record.attempt_id)).size,
    27,
  );
  for (const { turn, script } of repairs) {
    const id = turn.turn_id;
    assert.equal(script, synthesisInput("cases_86", turn.case_id, id));
    assert.equal(judgeText(criteria, turn, script).ok, true, id);
    const takes = candidates(id);
    assert.ok(
      new Set(takes.map((x) => x.record.synthesis.command)).size >= 2,
      id,
    );
    for (const { record, script: input } of takes) {
      assert.equal(input, script);
      assert.equal(record.input_sha256, sha256(script));
      assert.equal(record.criterion_sha256, criterionSha256(criteria, turn));
      assert.equal(
        record.synthesis.command.includes(numberRulesArg),
        !!turn.house_number,
      );
      if (turn.house_number)
        assert.deepEqual(record.synthesis.rule_files, criteria.recipe_files);
    }
  }
  assert.deepEqual(plan.rules, criteria.rules);
  assert.deepEqual(plan.engines, criteria.engines);
  assert.equal(plan.runtime, criteria.recognizer_runtime);
  assert.deepEqual(
    plan.candidates
      .filter(({ turn }) => turn.turn_id === b01)
      .map((t) => t.record.voice),
    [68, 68, 68],
  );
  assert.ok(candidates("utt_g01_02").every((x) => x.record.voice === 93));
  assert.ok(candidates(c12).every((x) => x.record.voice === 68));
});

test("the frozen judge refuses every lost 示例, changed door number, negation and homophone", () => {
  for (const { turn, script } of plan.originals) {
    const reject = (bad) =>
      assert.equal(judgeText(criteria, turn, bad).ok, false, turn.turn_id);
    for (const match of script.matchAll(/示例/gu)) {
      const start = match.index;
      for (const replacement of ["市立", ""])
        reject(script.slice(0, start) + replacement + script.slice(start + 2));
    }
    if (turn.house_number) {
      for (const other of [
        "",
        "2",
        "120",
        turn.house_number === "10" ? "十" : "二十",
      ])
        reject(script.replace(turn.house_number, other));
      reject(script.replace("號", "號之1"));
    }
    if (script.includes("訂")) reject(script.replace("訂", "定"));
    if (script.includes("不要訂")) reject(script.replace("不要訂", "要訂"));
    if (script.includes("沒辦法")) reject(script.replace("沒辦法", "有辦法"));
    if (turn.turn_id === b01) reject(script.replace("一位乘客", "十一位乘客"));
    if (turn.turn_id === "utt_b03_01")
      reject(script.replace("加輪椅", "將輪椅"));
  }
});

// Unit input only. The registered positive control is the DEV-10 recording,
// including the 300 ms Paraformer mishearing. No mock is written to a report.
const source = "a".repeat(40);
function fixture(item) {
  const read = (file) =>
    readFileSync(
      new URL(
        "../../../fixtures/voice-audio-e2e/" + file.location,
        import.meta.url,
      ),
    );
  const runs = () =>
    criteria.rules.positions_ms.map((position_ms) => ({
      position_ms,
      text: item.script,
    }));
  const audio = { wav: read(item.original), pcmu: read(item.transcoded) };
  const record = {
    ...item.record,
    source_commit: source,
    evidence_kind: "offline_two_recognizers",
    wav_sha256: item.original.sha256,
    pcmu_sha256: item.transcoded.sha256,
    measurements: { Paraformer: runs(), SenseVoice: runs() },
    stopped_early: false,
  };
  return { audio, record };
}

test("control is bound to both byte streams, source revision and all 22 ordered positions", () => {
  const item = original(g01);
  const { record, audio } = fixture(item);
  const { Paraformer, SenseVoice } = record.measurements;
  Paraformer[3].text = item.script.replace("叫車", "轎車");
  const verify = (row = record, bytes = audio) =>
    verifyRecording(item, row, bytes, source);
  assert.equal(verify().eligible, true);
  assert.equal(verify().engines.Paraformer.passed, 10);
  for (const name of ["wav", "pcmu"])
    assert.throws(
      () => verify(record, { ...audio, [name]: audio[name].subarray(1) }),
      /audio_mismatch/u,
    );
  for (const field of ["wav_sha256", "pcmu_sha256"])
    assert.throws(
      () => verify({ ...record, [field]: sha256("other") }),
      /stale_original/u,
    );
  assert.throws(
    () => verify({ ...record, source_commit: "b".repeat(40) }),
    /wrong_attempt/u,
  );
  assert.throws(
    () => verify({ ...record, case_id: "VA-B01" }),
    /wrong_attempt/u,
  );
  assert.throws(
    () =>
      verify({
        ...record,
        measurements: { Paraformer, SenseVoice: SenseVoice.toReversed() },
      }),
    /positions_invalid/u,
  );
  assert.throws(
    () => verify({ ...record, measurements: { SenseVoice } }),
    /recognizers_invalid/u,
  );
  for (const name of ["Paraformer", "SenseVoice"]) {
    const broken = structuredClone(record);
    for (const row of broken.measurements[name].slice(0, 4)) row.text = "";
    assert.equal(verify(broken).eligible, false);
    assert.throws(
      () =>
        verify({
          ...broken,
          stopped_early: true,
          measurements: {
            [name]: broken.measurements[name].slice(0, 4),
            [name === "Paraformer" ? "SenseVoice" : "Paraformer"]: [],
          },
        }),
      /incomplete_measurement/u,
    );
  }
});

test("a rejected attempt still needs its own bytes, recipe and voice", () => {
  const { record, audio } = fixture(original(b01));
  const take = candidates(b01)[0];
  for (const runs of Object.values(record.measurements))
    for (const row of runs) row.text = "";
  const claimed = { ...record, ...take.record };
  const verify = (overrides) =>
    verifyRecording(take, { ...claimed, ...overrides }, audio, source);
  assert.throws(() => verify({}), /reused_clip/u);
  assert.throws(() => verify({ voice: 93 }), /wrong_attempt/u);
  assert.throws(
    () => verify({ synthesis: candidates(b01)[1].record.synthesis }),
    /wrong_attempt/u,
  );
  assert.throws(
    () =>
      verify({ wav_sha256: sha256("changed"), pcmu_sha256: sha256("changed") }),
    /audio_mismatch/u,
  );
});

test("B01 diagnostics distinguish two literal place prefixes and the exact house number", () => {
  const item = original(b01);
  const { record, audio } = fixture(item);
  for (const row of record.measurements.Paraformer)
    row.text = item.script.replace("示例", "市立").replace("20號", "二十號");
  for (const row of record.measurements.SenseVoice)
    row.text = item.script.replace("20號", "120號");
  const result = verifyRecording(item, record, audio, source);
  assert.equal(result.eligible, false);
  assert.deepEqual(result.literal_counts, {
    示例: { required: 2, Paraformer: 0, SenseVoice: 11 },
    "20號": { required: 1, Paraformer: 0, SenseVoice: 0 },
  });
  assert.equal(result.engines.Paraformer.house_number.right, 11);
  assert.equal(result.engines.SenseVoice.house_number.wrong, 11);
});

test("L01 mix diagnostics require both parents and never give the dry clip a score", () => {
  const { record, audio } = fixture(original("utt_l01_01"));
  const noise = sha256("test noise");
  // Pure unit input. The actual UA noise mix is measured by --overlay-out.
  const wav = Buffer.from(audio.wav);
  inspectWav(wav).pcm.writeInt16LE(1000, 0);
  const pcmu = transcodeWavToPcmu(wav).bytes;
  const mix = {
    diagnostic_only: true,
    source_commit: source,
    turn_id: record.turn_id,
    criterion_sha256: record.criterion_sha256,
    speech_pcmu: record.pcmu_sha256,
    noise_pcmu: noise,
    wav_sha256: sha256(wav),
    pcmu_sha256: sha256(pcmu),
    measurements: structuredClone(record.measurements),
  };
  mix.measurements.Paraformer[0].text = "";
  const check = (changes) =>
    verifyOverlay(record, noise, { ...mix, ...changes }, { wav, pcmu }, source);
  const result = check({});
  assert.deepEqual(result.passed, { Paraformer: 10, SenseVoice: 11 });
  assert.equal(result.eligible, undefined);
  for (const key of [
    "speech_pcmu",
    "noise_pcmu",
    "wav_sha256",
    "pcmu_sha256",
    "source_commit",
  ])
    assert.throws(() => check({ [key]: sha256("other") }), /overlay_mismatch/u);
  assert.throws(() => check({ diagnostic_only: false }), /overlay_mismatch/u);
  mix.measurements.SenseVoice.pop();
  assert.throws(() => check({}), /overlay_positions/u);
});

test("formal plans retain caller order, B03 gap, L01 noise and the separate B01 refusal", async () => {
  const evidence = await usage();
  assert.equal(evidence.direct.length, 13);
  for (const row of evidence.direct) {
    const { turns_or_steps: steps } = fixtureFor(
      row.case_id,
    ).reproducible_inputs;
    assert.deepEqual(
      row.sequence,
      steps.map((s) => s.source_utterance_ref ?? s.event_ref),
    );
    assert.equal(row.sequence[row.step - 1], row.turn_id);
    assert.equal(row.actor, "caller");
  }
  const byTurn = (id) => evidence.direct.find((r) => r.turn_id === id);
  assert.equal(byTurn("utt_l01_01").overlays.length, 1);
  assert.deepEqual(
    byTurn("utt_b03_01").gaps.map((r) => r.turn_id),
    ["utt_b03_03"],
  );
  assert.deepEqual(
    evidence.booking.map((r) => [r.branch, r.media.turn_id, r.allowed_stages]),
    [
      ["request", b01, ["first", "pre_readback"]],
      ["confirm", "utt_b01_02", ["post_readback"]],
      ["reject", c12, ["post_readback"]],
    ],
  );
  assert.equal(evidence.booking[2].event_ref, "evt_b01_rb");
  assert.equal(
    evidence.booking[2].media.transcoded_sha256,
    byTurn(c12).transcoded.sha256,
  );
  assert.deepEqual(byTurn(c12).sequence, [
    "evt_c12_accepted",
    c12,
    "evt_c12_reconcile",
  ]);
  assert.deepEqual(
    evidence.smoke.map((s) => s.order),
    [2, 3, 5, 8, 9, 10],
  );
  assert.ok(
    evidence.smoke
      .find((s) => s.order === 3)
      .checks.includes("same_booking_receipt_as_step_2"),
  );
  assert.deepEqual(
    evidence.uses.map((r) => r.case_id),
    shared,
  );
  for (const row of evidence.uses) {
    assert.equal(row.commands, 0);
    assert.equal(row.reason, "missing_material");
    assert.deepEqual(row.missing, [
      {
        case_id: row.case_id,
        role: "request",
        reason: "clip_not_recognisable",
      },
    ]);
    assert.equal(row.roles[0].pcmu_sha256, byTurn(b01).transcoded.sha256);
    assert.equal(row.roles[1].hear, "readback");
    assert.equal(row.roles[1].effect, "create_booking");
    assert.ok(row.probes.every((probe) => probe.status === "not_run"));
  }
  const current = evidence.corpus_listening.filter((x) => x.current);
  assert.deepEqual(
    current.find((r) => r.turn === b01).consumers,
    shared.map((id) => id + "/request"),
  );
  assert.deepEqual(
    current.find((r) => r.turn === "utt_b01_02").consumers,
    shared.map((id) => id + "/confirm"),
  );
  assert.equal(current.length, 4);
  assert.equal(evidence.corpus_listening.length, 7);
  assert.ok(
    evidence.corpus_listening
      .filter((r) => !r.current)
      .every((r) => r.consumers.length === 0),
  );
});

let library;
for (const id of shared)
  test(`${id} rejects a single substituted role, foreign case, stale score or reordered plan`, async () => {
    library ??= loadTriggers({ env: {} });
    const plan = await (await library).prepare(id);
    checkTriggerUse(id, plan);
    const reject = (change, error) => {
      const bad = structuredClone(plan);
      change(bad);
      assert.throws(() => checkTriggerUse(id, bad), error);
    };
    reject((p) => p.turns.reverse(), /wrong_role/u);
    reject((p) => p.turns.pop(), /incomplete_roles/u);
    reject((p) => (p.turns[0].source = p.turns[1].source), /wrong_role/u);
    reject((p) => (p.turns[1].effect = "cancel_booking"), /wrong_role/u);
    reject((p) => (p.turns[1].hear = null), /wrong_role/u);
    reject(
      (p) => (p.turns[0].pcmu_sha256 = p.turns[1].pcmu_sha256),
      /wrong_clip/u,
    );
    reject((p) => (p.turns[0].listening = p.turns[1].listening), /wrong_clip/u);
    reject(
      (p) => (p.turns[0].media = p.turns[1].media),
      /blocked_request_released/u,
    );
    reject((p) => (p.reference_case_id = "VA-B01"), /wrong_trigger/u);
    reject((p) => (p.transport_only = true), /wrong_trigger/u);
    reject((p) => (p.missing = []), /unexpected_gaps/u);
    if (id === "VA-H09") reject((p) => (p.turns[2].after = []), /wrong_role/u);
    if (id === "VA-S05")
      reject((p) => p.turns[2].after.reverse(), /wrong_role/u);
    if (id === "VA-R09" || id === TIMEOUT_VARIANT)
      reject((p) => (p.ending = null), /wrong_trigger/u);
    assert.throws(
      () => checkTriggerUse(id === "VA-H09" ? "VA-R09" : "VA-H09", plan),
      /wrong_trigger/u,
    );
  });

// Synthetic database/clock boundary. The settlement and replay checks are
// the same ones used after the real hangup and lost-reply triggers.
test("the formal trigger audit rejects a replay of another order or another operation", async () => {
  const hashId = (kind, value) => sha256([kind, value].join("/"));
  for (const id of ["VA-R09", TIMEOUT_VARIANT]) {
    const plan = await (
      await (library ??= loadTriggers({ env: {} }))
    ).prepare(id);
    const ending = {
      type: plan.ending,
      proposalIdHash: hashId("proposal", "P"),
      operationIdHash: hashId("operation", "O"),
      committedReceiptIdHash: "receipt",
      receiptIdHash: "receipt",
      authorizedAtMs: 1,
      lostAtMs: 2,
      queriedAtMs: 3,
      reconciledAtMs: 4,
      requestedAtMs: 1,
      byeAtMs: 2,
      announced: false,
    };
    const audit = (orderId, operationRef) =>
      auditOutcome({
        result: {
          case_id: id,
          ending,
          reason: "triggers_complete",
          commands: [{ callIdHash: "call" }],
        },
        hashId,
        clock: { now: () => 5 },
        timeoutMs: 10,
        readers: {
          readCall: async () => ({
            receiptStatus: "succeeded",
            orderId: "A",
            operationRef,
            proposalRef: "P",
            carrierLegId: "leg",
          }),
          replay: async () => ({ outcome: "idempotent_replay", orderId }),
          readCarrier: async () => ({ legId: "leg", endedAtMs: 2 }),
          readEffects: async () => ({
            orders: 1,
            receipts: 1,
            confirmations: 1,
            dispatches: 1,
          }),
          readMediaStop: async () => ({
            lastCallerMs: 1,
            lastAssistantMs: 1,
            byeMs: 2,
          }),
          readRecording: async () => ({ archived: true, callIdHash: "call" }),
          readFollowUp: async () => ({
            saved: true,
            operationIdHash: ending.operationIdHash,
          }),
        },
      });
    const positive = await audit("A", "O");
    assert.deepEqual(positive.violated, []);
    assert.deepEqual(positive.missing, []);
    assert.equal(positive.formal_status, "not_run");
    assert.deepEqual((await audit("B", "O")).violated, [
      "same_order_on_replay",
    ]);
    assert.deepEqual((await audit("A", "other")).violated, [
      "operation_settled",
    ]);
  }
});
