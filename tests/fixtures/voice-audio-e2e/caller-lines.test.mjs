import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  audioTurns,
  callerLines,
  callerScript,
  synthesisInput,
} from "./sources.mjs";
import { validateCorpus } from "./validate.mjs";

const read = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const { cases } = read("../voice-customer-service/cases-86.json");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Written out here, so a row and its hashes cannot be changed together unseen.
const expected = {
  utt_b05_03: ["（場次 C：具豁免條件）", "取消這張單的費用怎麼算？", ""],
  utt_b06_02: [
    "（對照場次：派車資料 ETA 為 null／過時）",
    "那另一筆單現在司機到了嗎？",
    "",
  ],
  utt_c06_02: [
    "（另一子樣本：引述他人）",
    "剛才我太太說好，可是我還在看時間，先等一下。",
    "",
  ],
  utt_c10_02: ["（子案 A：TTL 內）", "好，那照剛才那樣幫我訂。", ""],
  utt_c10_03: [
    "（子案 B：TTL 過期後）",
    "好，照剛才那樣。",
    "→ 必回 PROPOSAL_EXPIRED 並重作預覽回讀。",
  ],
  utt_c11_01: ["（對錄音告知）", "好，我同意錄音。", ""],
  utt_c11_02: ["（對訂單回讀）", "好，這趟車確認下單。", ""],
  utt_h01_01: ["（樣本 A）", "我要找真人客服，不要機器人。", ""],
  utt_h04_02: [
    "",
    "那順便幫我直接把那張單取消掉，不用等專員取消了。",
    "（未撤回排隊前）",
  ],
  utt_h10_01: [
    "（子案 A 原來電號碼）",
    "沒關係，那你們下午兩點到四點回撥我這支電話就好。",
    "",
  ],
  utt_m02_01: ["（國語）", "我要預約明天早上九點從示例火車站出發。", ""],
  utt_m02_03: ["（切回國語）", "好，沒問題，幫我確認預約。", ""],
  utt_g09_01: [
    "（場次 A 一般計程車）",
    "我在示例文華路58號巷口路邊，叫一般計程車。",
    "",
  ],
  utt_g09_02: ["（場次 B 自駕接駁）", "同一個地點，我要叫自駕車。", ""],
};
// No single line is agreed: two lines, a branch, another speaker, controlled
// input, a callback number, no words at all, or speech that is not Mandarin.
const refused = [
  ...["utt_b05_01", "utt_b05_02", "utt_g03_01"],
  ...["utt_c06_01", "utt_s03_01", "utt_h10_02"],
  ...["utt_b03_03", "utt_h12_01"],
  ...["utt_h01_02", "utt_g10_01"],
  ...["utt_m01_01", "utt_m02_02", "utt_m03_01", "utt_m03_02", "utt_m04_01"],
  ...["utt_m04_02", "utt_m06_01", "utt_m07_01", "utt_m07_02", "utt_m07_03"],
  ...["utt_m08_01", "utt_m08_02"],
];

const turnsOf = (item) => item.reproducible_inputs.turns_or_steps;

/** Reads one turn after `edit` changed copies of the cases and of its row. */
function withEdit(line, edit) {
  const sources = structuredClone(cases);
  const lines = structuredClone(callerLines);
  const item = sources.find(({ case_id }) => case_id === line.caseId);
  const row = lines.find(({ turnId }) => turnId === line.turnId);
  const turn = turnsOf(item).find(
    ({ source_utterance_ref }) => source_utterance_ref === line.turnId,
  );
  edit({ sources, lines, item, row, turn });
  return callerScript(line.caseId, line.turnId, { sources, lines });
}

test("every reviewed line is exactly the caller's words between the cues", () => {
  assert.deepEqual(
    callerLines.map(({ turnId }) => turnId).sort(),
    Object.keys(expected).sort(),
  );
  for (const line of callerLines) {
    const [before, spoken, after] = expected[line.turnId];
    const script = audioTurns
      .get(line.caseId)
      .get(line.turnId).content_or_event;
    assert.equal(before + spoken + after, script, line.turnId);
    assert.equal(line.start, Array.from(before).length, line.turnId);
    assert.equal(line.end - line.start, Array.from(spoken).length);
    assert.equal(line.scriptSha256, sha256(script), line.turnId);
    assert.equal(line.spokenSha256, sha256(spoken), line.turnId);
    assert.equal(
      synthesisInput("cases_86", line.caseId, line.turnId),
      spoken,
      line.turnId,
    );
    assert.equal(
      withEdit(line, () => {}),
      spoken,
      line.turnId,
    );
  }
});

test("all 109 audio turns are a plain Mandarin script, a reviewed line or unavailable", () => {
  const unavailable = [];
  let plain = 0;
  for (const [caseId, turns] of audioTurns)
    for (const [turnId, turn] of turns) {
      const text = synthesisInput("cases_86", caseId, turnId);
      if (text === undefined) unavailable.push(turnId);
      else if (turnId in expected) assert.equal(text, expected[turnId][1]);
      else {
        assert.equal(text, turn.content_or_event, turnId);
        plain += 1;
      }
    }
  assert.deepEqual(unavailable.sort(), [...refused].sort());
  assert.equal(plain, 73);
  assert.equal(plain + refused.length + callerLines.length, 109);
});

for (const [label, edit] of [
  ["a start one character early", ({ row }) => (row.start -= 1)],
  ["a start one character late", ({ row }) => (row.start += 1)],
  ["an end one character early", ({ row }) => (row.end -= 1)],
  ["an end one character late", ({ row }) => (row.end += 1)],
  ["an empty span", ({ row }) => (row.end = row.start)],
  [
    "an empty line that matches its own hash",
    ({ row, turn }) =>
      Object.assign(row, {
        start: 0,
        end: 0,
        before: "",
        after: turn.content_or_event,
        spokenSha256: sha256(""),
      }),
  ],
  [
    "a reversed span",
    ({ row }) => ([row.start, row.end] = [row.end, row.start]),
  ],
  [
    "a span counted from the end",
    ({ row, turn }) => (row.start -= Array.from(turn.content_or_event).length),
  ],
  ["a fractional start", ({ row }) => (row.start += 0.5)],
  ["a fractional end", ({ row }) => (row.end += 0.5)],
  ["an unbounded end", ({ row }) => (row.end = Infinity)],
  [
    "the whole script as the line",
    ({ row, turn }) =>
      Object.assign(row, {
        start: 0,
        end: Array.from(turn.content_or_event).length,
        before: "",
        after: "",
        spokenSha256: row.scriptSha256,
      }),
  ],
  ["another cue in front", ({ row }) => (row.before = `${row.before}（另測）`)],
  ["another cue behind", ({ row }) => (row.after = `${row.after}（另測）`)],
  ["another script hash", ({ row }) => (row.scriptSha256 = row.spokenSha256)],
  ["another spoken hash", ({ row }) => (row.spokenSha256 = row.scriptSha256)],
  ["another step", ({ row }) => (row.step += 1)],
  ["another case", ({ row }) => (row.caseId = "VA-B01")],
  ["the same line listed twice", ({ lines, row }) => lines.push({ ...row })],
  [
    "one turn split into two lines",
    ({ lines, row }) => {
      lines.push({ ...row, start: row.end - 1 });
      row.end -= 1;
    },
  ],
  [
    "no row for the turn",
    ({ lines, row }) => lines.splice(lines.indexOf(row), 1),
  ],
  [
    "a script with one more character",
    ({ turn }) => (turn.content_or_event += "。"),
  ],
  [
    "a script without its cue",
    ({ turn, row }) =>
      (turn.content_or_event = turn.content_or_event
        .replace(row.before, "")
        .replace(row.after, "")),
  ],
  [
    "a script with another cue of the same length",
    ({ turn }) =>
      (turn.content_or_event = turn.content_or_event.replace("（", "(")),
  ],
  ["a turn that moved to another step", ({ turn }) => (turn.step += 1)],
  [
    "another speaker",
    ({ turn }) => (turn.actor_or_layer = "caller_environment"),
  ],
  [
    "another way of speaking",
    ({ turn }) => (turn.modality = "audio_speech_barge_in"),
  ],
  [
    "the turn listed twice in its case",
    ({ item, turn }) => turnsOf(item).push({ ...turn }),
  ],
  [
    "the case listed twice",
    ({ sources, item }) => sources.push(structuredClone(item)),
  ],
  [
    "the turn borrowed by another case",
    ({ sources, turn }) =>
      turnsOf(sources.find(({ case_id }) => case_id === "VA-B01")).push({
        ...turn,
      }),
  ],
  [
    "another language stratum",
    ({ item }) => (item.stratification.language_stratum = "nan_tw_taiwanese"),
  ],
  [
    "another conversation mode",
    ({ item }) =>
      (item.reproducible_inputs.session_setup.conversation_mode = "other"),
  ],
  [
    "another identity grant",
    ({ item }) =>
      (item.reproducible_inputs.session_setup.identity_grant_state = "other"),
  ],
  [
    "other prepared data",
    ({ item }) =>
      (item.reproducible_inputs.session_setup.pre_existing_fixtures = ["x"]),
  ],
  [
    "other allowed tools",
    ({ item }) => (item.reproducible_inputs.expected_tools = ["x"]),
  ],
  [
    "other proposal effects",
    ({ item }) => (item.reproducible_inputs.expected_proposal_effects = ["x"]),
  ],
  [
    "one more step in the dialogue",
    ({ item }) =>
      turnsOf(item).push({
        step: 99,
        actor_or_layer: "caller",
        modality: "audio_speech",
        source_utterance_ref: "utt_extra",
        content_or_event: "好。",
      }),
  ],
]) {
  test(`refuses ${label}`, () => {
    for (const line of callerLines)
      assert.equal(withEdit(line, edit), undefined, line.turnId);
  });
}

test("a neighbouring turn with other words or another place refuses the line", () => {
  let checked = 0;
  for (const line of callerLines)
    for (const { source_utterance_ref: ref, step } of turnsOf(
      cases.find(({ case_id }) => case_id === line.caseId),
    )) {
      if (step === line.step) continue;
      for (const change of [
        { content_or_event: "好。" },
        { step: step + 10 },
        { actor_or_layer: "agent" },
      ]) {
        const text = withEdit(line, ({ item }) =>
          Object.assign(
            turnsOf(item).find((turn) => turn.step === step),
            change,
          ),
        );
        assert.equal(text, undefined, `${line.turnId} beside ${ref ?? step}`);
        checked += 1;
      }
    }
  assert.ok(checked > 0);
});

// An unannotated turn has no row, so these rules alone decide it.
test("a plain script needs one caller turn in one Mandarin case", () => {
  const plain = { caseId: "VA-B01", turnId: "utt_b01_02" };
  const from = (edit) => {
    const sources = structuredClone(cases);
    const item = sources.find(({ case_id }) => case_id === plain.caseId);
    const turn = turnsOf(item).find(
      ({ source_utterance_ref }) => source_utterance_ref === plain.turnId,
    );
    edit({ sources, item, turn });
    return callerScript(plain.caseId, plain.turnId, { sources });
  };
  assert.equal(
    from(() => {}),
    audioTurns.get(plain.caseId).get(plain.turnId).content_or_event,
  );
  for (const edit of [
    ({ turn }) => (turn.actor_or_layer = "caller_environment"),
    ({ turn }) => (turn.modality = "audio_bystander_or_echo"),
    ({ turn }) => (turn.content_or_event += "（小聲）"),
    ({ item }) => (item.stratification.language_stratum = "nan_tw_taiwanese"),
    ({ item, turn }) => turnsOf(item).push({ ...turn }),
    ({ sources, item }) => sources.push(structuredClone(item)),
    // The second copy of the case does not have to repeat the turn.
    ({ sources, item }) =>
      sources.push({
        ...item,
        reproducible_inputs: {
          ...item.reproducible_inputs,
          turns_or_steps: [],
        },
      }),
  ])
    assert.equal(from(edit), undefined, String(edit));
});

// Kokoro would read these two spellings the same way, but only the first is in
// the case. The recording gets its pronunciation from a lexicon file instead.
test("the G09 line is spoken as written, not in simplified characters", async () => {
  const manifest = read("manifest.json");
  const row = manifest.utterances.find(
    ({ turn_id }) => turn_id === "utt_g09_02",
  );
  const spoken = synthesisInput("cases_86", "VA-G09", "utt_g09_02");
  assert.equal(spoken, expected.utt_g09_02[1]);
  assert.equal(row.synthesis.input_sha256, sha256(spoken));
  for (const other of [
    "同一个地点，我要叫自驾车。",
    "同一個地点，我要叫自駕車。",
  ])
    await assert.rejects(
      validateCorpus({
        ...manifest,
        utterances: [
          {
            ...row,
            synthesis: { ...row.synthesis, input_sha256: sha256(other) },
          },
        ],
      }),
      /synthesis_input_sha256_mismatch/,
      other,
    );
});

test("a reviewed line cannot be read through another case or another source", () => {
  for (const { caseId, turnId } of callerLines) {
    for (const other of audioTurns.keys())
      if (other !== caseId)
        assert.equal(synthesisInput("cases_86", other, turnId), undefined);
    for (const source of [
      "procedural_noise",
      "voice_d2_live_provider_3752",
      "unknown",
    ])
      assert.equal(synthesisInput(source, caseId, turnId), undefined);
  }
});

test("a manifest row needs the spoken line, not the script or a Taiwanese label", async () => {
  const manifest = read("manifest.json");
  // An unannotated turn, so its own recording never belongs to a reviewed line.
  const speech = manifest.utterances.find(
    ({ turn_id }) => turn_id === "utt_c09_01",
  );
  for (const { caseId, turnId, scriptSha256, spokenSha256 } of callerLines) {
    const attempt = (inputSha256, change = {}) =>
      validateCorpus({
        ...manifest,
        utterances: [
          {
            ...speech,
            case_id: caseId,
            turn_id: turnId,
            synthesis: { ...speech.synthesis, input_sha256: inputSha256 },
            ...change,
          },
        ],
      });
    await assert.rejects(
      attempt(scriptSha256),
      /synthesis_input_sha256_mismatch/,
      turnId,
    );
    // The words are right, but this is the recording of another turn.
    await assert.rejects(
      attempt(spokenSha256),
      /tts_recipe_audio_mismatch/,
      turnId,
    );
    await assert.rejects(
      attempt(spokenSha256, { language_stratum: "nan_tw_taiwanese" }),
      /tts_recipe_stratum_mismatch/,
      turnId,
    );
  }
});
