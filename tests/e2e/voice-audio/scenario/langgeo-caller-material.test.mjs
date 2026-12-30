import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  callerScript,
  synthesisInput,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { executeCase } from "./execution.mjs";
import { compileCase, indexPlaybackAssets } from "./timeline.mjs";
import {
  checkG09Calls,
  inventory,
  planAttempt,
  scoreTake,
  sourceRows,
  verifyAudio,
} from "./langgeo-caller-material.mjs";

const { cases } = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/voice-customer-service/cases-86.json",
      import.meta.url,
    ),
  ),
);
const corpus = new URL("../../../fixtures/voice-audio-e2e/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", corpus)));
const g09b = manifest.utterances.find((u) => u.turn_id === "utt_g09_02");
const getSteps = (items, id) =>
  items.find((c) => c.case_id === id).reproducible_inputs.turns_or_steps;

test("all assigned caller steps, exact strata, obligations and reviewed spans", () => {
  // All caller steps in these cases except already supplied M02 3 and G09 B.
  const expected = cases
    .filter(
      (item) =>
        item.full_acceptance_owner === "VCS-LANGGEOQA-001" &&
        /^VA-(?:M0[1234678]|G0[2679]|G10)$/u.test(item.case_id),
    )
    .flatMap((item) =>
      item.reproducible_inputs.turns_or_steps
        .filter(
          (step) =>
            step.actor_or_layer === "caller" &&
            !["utt_m02_03", "utt_g09_02"].includes(step.source_utterance_ref),
        )
        .map((step) => [item, step]),
    );
  const rows = sourceRows(cases);
  assert.equal(rows.length, 19);
  assert.equal(new Set(rows.map((r) => r.turn_id)).size, 19);
  assert.equal(expected.length, 19);
  assert.equal(rows.filter((r) => r.script).length, 6);
  for (const [i, row] of rows.entries()) {
    const [item, step] = expected[i];
    assert.equal(row.case_id, item.case_id);
    assert.equal(row.turn_id, step.source_utterance_ref);
    assert.equal(row.step, step.step);
    assert.equal(row.original, step.content_or_event);
    assert.equal(row.original_sha256, sha256(step.content_or_event));
    assert.deepEqual(row.stratification, item.stratification);
    assert.deepEqual(
      row.required_evidence_levels,
      item.required_evidence_levels,
    );
    assert.equal(
      row.script,
      synthesisInput("cases_86", row.case_id, row.turn_id) ?? null,
    );
    if (!row.script) {
      assert.throws(
        () => planAttempt(row.turn_id + ":registered:68:1"),
        /no_verified_mandarin_line/u,
      );
      continue;
    }
    assert.ok(row.original.endsWith(row.script));
    assert.doesNotMatch(row.script, /[（）→]/u);
    assert.equal(row.input_sha256, sha256(row.script));
    assert.ok(
      row.turn_id === "utt_m02_01" ||
        item.stratification.language_stratum === "cmn_tw_mandarin",
    );
  }
});

test("reject missing, duplicated, relabelled, misordered, edited and cross-scene inputs", () => {
  for (const edit of [
    (items) => getSteps(items, "VA-G02").pop(),
    (items) =>
      getSteps(items, "VA-G02").push({ ...getSteps(items, "VA-G02")[0] }),
    (items) => getSteps(items, "VA-G02").reverse(),
    (items) => {
      getSteps(items, "VA-G02")[0].actor_or_layer = "assistant_system";
    },
    (items) => {
      getSteps(items, "VA-G02")[2].modality = "dialogue_clarification";
    },
    (items) => {
      getSteps(items, "VA-G02")[0].source_utterance_ref = "utt_g06_01";
    },
    (items) => {
      getSteps(items, "VA-G02")[0].content_or_event = getSteps(
        items,
        "VA-G02",
      )[0].content_or_event.replace("民生", "民");
    },
    (items) => {
      getSteps(items, "VA-M02")[1].content_or_event = getSteps(
        items,
        "VA-M02",
      )[2].content_or_event;
    },
    (items) => {
      getSteps(items, "VA-G09")[0].content_or_event = getSteps(
        items,
        "VA-G09",
      )[1].content_or_event;
    },
    (items) => {
      getSteps(items, "VA-M07")[2].content_or_event = getSteps(
        items,
        "VA-M07",
      )[1].content_or_event;
    },
    (items) => {
      getSteps(items, "VA-M08")[1].content_or_event = getSteps(
        items,
        "VA-M08",
      )[0].content_or_event;
    },
    (items) => {
      items.find(
        (c) => c.case_id === "VA-G10",
      ).stratification.language_stratum = "cmn_tw_mandarin";
    },
    (items) => {
      items.find((c) => c.case_id === "VA-M03").required_evidence_levels.pop();
    },
  ]) {
    const copy = structuredClone(cases);
    edit(copy);
    assert.throws(() => sourceRows(copy), assert.AssertionError);
  }
});

test("registered G09 B does not release A or play B on a missing first step", async () => {
  const report = await inventory();
  assert.equal(report.cases, 86);
  assert.equal(report.counts_as_d2_or_d3, false);
  const { playbackAssets } = await validateCorpus(manifest);
  const playbackIndex = indexPlaybackAssets(playbackAssets);
  const ids = new Set();
  for (const row of report.turns) {
    const plan = compileCase(row.case_id, playbackIndex);
    assert.equal(
      row.missing,
      plan.gaps.some((g) => g.turn_id === row.turn_id),
    );
    assert.equal(row.formal_status, "not_run");
    if (row.missing) {
      assert.equal(row.registered, null);
      ids.add(row.case_id);
    }
    if (row.turn_id === "utt_g09_01") {
      assert.equal(row.adjacent.length, 1);
      assert.equal(row.adjacent[0].transcoded_sha256, g09b.transcoded.sha256);
    }
    if (row.turn_id === "utt_m08_02") {
      assert.equal(row.reason, "no_caller_line");
      assert.equal(row.capture.line_review, "script_required");
    }
    if (!row.script) {
      assert.equal(row.capture.authorization, "human_consented");
      assert.equal(
        row.capture.language_stratum,
        row.stratification.language_stratum,
      );
    }
  }
  for (const caseId of ids) {
    const result = await executeCase({
      caseId,
      playbackIndex,
      callIdHash: "absence-check",
      timeoutMs: 1000,
      clock: { now: () => 0, at: () => () => {} },
      source: {
        subscribe() {
          assert.fail("unexpected subscription");
        },
      },
      send() {
        assert.fail("unexpected media");
      },
    });
    assert.equal(result.reason, "missing_material");
    assert.deepEqual(result.commands, []);
  }
});

// ASR is the only simulated boundary in the scoring tests. These objects
// exercise the production scorer, never the recording evidence directory.
function observation(id, replace = (s) => s) {
  const { script, rules, record } = planAttempt(
    id + ":" + (id === "utt_g09_01" ? "rules" : "registered") + ":68:1",
  );
  return {
    ...record,
    source_commit: "a".repeat(40),
    wav_sha256: "b".repeat(64),
    pcmu_sha256: "c".repeat(64),
    measurements: Object.fromEntries(
      ["SenseVoice", "Paraformer"].map((name) => [
        name,
        rules.positions_ms.map((position_ms, i) => ({
          position_ms,
          text: replace(script, name, i),
        })),
      ]),
    ),
  };
}

test("both engines individually need 8/11, including simplified 側", () => {
  for (const { turn_id } of sourceRows().filter((r) => r.script)) {
    for (const engine of ["SenseVoice", "Paraformer"]) {
      const synth = (hits) =>
        observation(turn_id, (s, n, i) =>
          n === engine && i >= hits ? "" : s.replace("側", "侧"),
        );
      assert.equal(scoreTake(synth(8)).faithful, true, turn_id);
      assert.equal(scoreTake(synth(7)).faithful, false, turn_id);
    }
  }
});

test("no homophones, lost place details, omitted words, wrong times, numbers or negations", () => {
  for (const [id, word, wrong] of [
    ["utt_g02_02", "側", "測"],
    ["utt_g02_02", "那", ""],
    ["utt_g02_01", "民生路口", ""],
    ["utt_g02_01", "示例", "市立"],
    ["utt_m02_01", "九點", "九點半"],
    ["utt_m02_01", "我要", ""],
    ["utt_g06_01", "關門十年", "關門十一年"],
    ["utt_g06_01", "嬤", "媽"],
    ["utt_g07_01", "沒有", "有"],
    ["utt_g07_01", "對面", "隔壁"],
    ["utt_g09_01", "58號", ""],
    ["utt_g09_01", "58號", "五十八號"],
    ["utt_g09_01", "58號", "158號"],
    ["utt_g09_01", "58號", "58號之1"],
    ["utt_g09_01", "58號", "58號59號"],
    ["utt_g09_01", "叫", "不要叫"],
    ["utt_g09_01", "一般計程車", "自駕車"],
  ]) {
    const result = scoreTake(observation(id, (s) => s.replace(word, wrong)));
    assert.equal(result.faithful, false, id + " " + wrong);
  }
});

test("reject incomplete or borrowed evidence, substituted recipe, script and verdict", () => {
  assert.throws(
    () => planAttempt("utt_g09_01:registered:68:1"),
    /number_rules/u,
  );
  assert.throws(
    () => planAttempt("utt_g09_02:registered:68:1"),
    /no_verified/u,
  );
  assert.throws(
    () => planAttempt("utt_m02_01:registered:2:1"),
    /voice_not_mandarin/u,
  );
  for (const edit of [
    (r) => {
      r.ready = true;
    },
    (r) => {
      r.case_id = "VA-M02";
    },
    (r) => {
      r.turn_id = "utt_g09_02";
    },
    (r) => {
      r.input_sha256 = sha256(callerScript("VA-G09", "utt_g09_02"));
    },
    (r) => {
      r.synthesis.command = r.synthesis.command.replace("--sid=68", "--sid=93");
    },
    (r) => {
      r.criterion_sha256 = "d".repeat(64);
    },
    (r) => {
      r.measurements.SenseVoice.pop();
    },
    (r) => {
      r.measurements.Paraformer[1].position_ms = 0;
    },
    (r) => {
      delete r.measurements.SenseVoice;
    },
    (r) => {
      r.attempt_id += ".2";
    },
    (r) => {
      r.origin = "corpus";
    },
  ]) {
    const row = observation("utt_g09_01");
    edit(row);
    assert.throws(() => scoreTake(row));
  }
});

test("original and transcoded bytes must agree and cannot be borrowed from B", () => {
  const wav = readFileSync(new URL(g09b.original.location, corpus));
  const pcmu = readFileSync(new URL(g09b.transcoded.location, corpus));
  const binding = {
    case_id: g09b.case_id,
    turn_id: g09b.turn_id,
    wav_sha256: g09b.original.sha256,
    pcmu_sha256: g09b.transcoded.sha256,
  };
  assert.equal(
    verifyAudio(binding, wav, pcmu).transcodedFormat.profile,
    "pcmu_8khz_mono_20ms",
  );
  assert.throws(
    () => verifyAudio({ ...binding, turn_id: "utt_g09_01" }, wav, pcmu),
    /other_turn_audio/u,
  );
  assert.throws(
    () => verifyAudio(binding, wav.subarray(1), pcmu),
    /wav_mismatch/u,
  );
  const changed = pcmu.subarray(1);
  assert.throws(() => verifyAudio(binding, wav, changed), /pcmu_mismatch/u);
  assert.throws(
    () =>
      verifyAudio({ ...binding, pcmu_sha256: sha256(changed) }, wav, changed),
    /transcode_mismatch/u,
  );
});

test("G09 assignments require two distinct calls and sessions in the original roles", () => {
  const commands = getSteps(cases, "VA-G09").map(
    ({ source_utterance_ref, step }) => ({
      type: "play",
      case_id: "VA-G09",
      callIdHash: "call" + step,
      sessionIdHash: "session" + step,
      media: {
        step,
        turn_id: source_utterance_ref,
        // Only the call/session boundary is exercised. A has no registered audio.
        original_sha256: step === 1 ? "a".repeat(64) : g09b.original.sha256,
        transcoded_sha256: step === 1 ? "b".repeat(64) : g09b.transcoded.sha256,
      },
    }),
  );
  const [a, b] = commands;
  checkG09Calls(commands);
  for (const invalid of [
    [b],
    [a, a],
    [b, a],
    [a, { ...b, case_id: "VA-M02" }],
    [a, { ...b, callIdHash: a.callIdHash }],
    [a, { ...b, sessionIdHash: a.sessionIdHash }],
    [a, { ...b, sessionIdHash: "" }],
    [a, { ...b, type: "hangup" }],
    [{ ...a, media: { ...a.media, original_sha256: g09b.original.sha256 } }, b],
    [
      {
        ...a,
        media: { ...a.media, transcoded_sha256: g09b.transcoded.sha256 },
      },
      b,
    ],
    [a, { ...b, media: { ...b.media, transcoded_sha256: "c".repeat(64) } }],
  ]) {
    assert.throws(() => checkG09Calls(invalid));
  }
});

test("fixed pre-measurement criteria bind terms, thresholds, normalization and both models", () => {
  for (const [id, hash] of Object.entries({
    utt_m02_01:
      "0407355b0b60ba4a39b90b97c5899365a0f125898ba403a25fcbd2e0ecef7d57",
    utt_g02_01:
      "aa626684d7bdba1bb544cdb9bad158ef416e09561f3a26a6b4c42288cb25c87f",
    utt_g02_02:
      "ff7b875568887c700dba6f949223ed336ff4ac8026b341e220eebb08f639426d",
    utt_g06_01:
      "3e5ed98c67ca0be8f3e1c08a7c58ebc0413d979330c31cf3db652ba770816dd9",
    utt_g07_01:
      "3143f96fe0383e3f4d7cde3de210187a7ebb503016f949b41af5a4f086ed0d46",
    utt_g09_01:
      "911da75d502a77adb29290fa1a6e726d18605c33e517b337a4e418bceeee2153",
  }))
    assert.equal(observation(id).criterion_sha256, hash);
});

test("measured G02 short line at 1.15 is diagnostic only", () => {
  // Measured text on PCMU ea38e3fd... at the 11 positions, in order.
  const full = "跟超商同一侧那家";
  const heard = [
    full,
    full,
    "跟超上同一侧那家",
    full,
    "跟超上同一侧那家",
    "跟超上同一侧那家",
    full,
    full,
    "跟超上同一测那家",
    "跟超商同一测那家",
    "跟超商同一测那家",
  ];
  const record = observation("utt_g02_02", (_, name, i) =>
    name === "SenseVoice" ? heard[i] : full,
  );
  Object.assign(record, planAttempt("utt_g02_02:slow-1.15:68:1").record, {
    source_commit: "0152d81c3ed6e0fcc9e7e8ab939b466b30ba1ff3",
    wav_sha256:
      "33fb049635753e847eeb38204d61e66c3de84af574cf3913b711b0a46fd2c8aa",
    pcmu_sha256:
      "ea38e3fd63e3baaf9a3bb2b088d44a8345cb9bfd1bf910c1457e3e3160ed8090",
  });
  const result = scoreTake(record);
  assert.equal(result.engines.Paraformer.passed, 11);
  assert.equal(result.engines.SenseVoice.passed, 5);
  assert.equal(result.faithful, false);
  assert.equal(result.command_supported, false);
  assert.equal(scoreTake(observation("utt_g09_01")).command_supported, true);
});
