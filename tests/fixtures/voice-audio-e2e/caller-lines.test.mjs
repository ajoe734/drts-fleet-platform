import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  audioTurns,
  callerLines,
  callerScript,
  callerSegments,
  environmentLines,
  environmentScript,
  segmentScript,
  synthesisInput,
  wholeTurns,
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
// Turns that hold two lines, with every piece of the script in order: a cue is
// plain text, and a line is its scenario, its role and its words.
const splitTurns = {
  utt_b05_01: [
    "（場次 A：免費視窗內）",
    ["inside_free_window", "fee_question_no_commit", "取消這張單會收費嗎？"],
    ["inside_free_window", "after_verified_playout", "確認取消。"],
  ],
  utt_b05_02: [
    "（場次 B：品牌 B 逾時取消）",
    ["late_cancel_brand_b", "fee_question_no_commit", "取消這張單要收多少？"],
    ["late_cancel_brand_b", "after_verified_playout", "確認取消。"],
  ],
  utt_g03_01: [
    ["not_entrance", "caller", "不是便當店門口喔，我在對面公車站後面那邊。"],
    "（另測：",
    [
      "separate_rear_entrance_case",
      "separate_rear_entrance_case",
      "不是前門，改後門巷口",
    ],
    "）",
  ],
};
// The same for a turn that is not the caller's, with a sound in each piece.
const soundTurns = {
  utt_c06_01: [
    "（背景旁人／電視聲）",
    ["bystander", "bystander", "好啊，沒問題！"],
    "（或乘客轉頭對家人說：",
    ["aside_to_family", "aside_to_family", "好啦你先穿鞋，等我一下。"],
    "）",
  ],
};
// No single line is agreed: two lines, a branch, another speaker, controlled
// input, a callback number, no words at all, or speech that is not Mandarin.
const refused = [
  ...Object.keys(splitTurns), // Without a role.
  ...["utt_c06_01", "utt_s03_01", "utt_h10_02"],
  ...["utt_b03_03", "utt_h12_01"],
  ...["utt_h01_02", "utt_g10_01"],
  ...["utt_m01_01", "utt_m02_02", "utt_m03_01", "utt_m03_02", "utt_m04_01"],
  ...["utt_m04_02", "utt_m06_01", "utt_m07_01", "utt_m07_02", "utt_m07_03"],
  ...["utt_m08_01", "utt_m08_02"],
];

const turnsOf = (item) => item.reproducible_inputs.turns_or_steps;

/** The list that this reviewed row is in. */
const listOf = ({ role, actor }) =>
  actor ? environmentLines : role ? callerSegments : callerLines;
/** The words of a reviewed row, whichever of the three lists it is in. */
const readRow = ({ caseId, turnId, role, actor }, sources, lines) => {
  if (actor) return environmentScript(caseId, turnId, role, { sources, lines });
  return role === undefined
    ? callerScript(caseId, turnId, { sources, lines })
    : segmentScript(caseId, turnId, role, { sources, segments: lines });
};

/** Reads one turn after `edit` changed copies of the cases and of its row. */
function withEdit(line, edit, { read = line } = {}) {
  const sources = structuredClone(cases);
  const lines = structuredClone(listOf(line));
  const item = sources.find(({ case_id }) => case_id === line.caseId);
  const row = lines.find(
    ({ turnId, role }) => turnId === line.turnId && role === line.role,
  );
  const turn = turnsOf(item).find(
    ({ source_utterance_ref }) => source_utterance_ref === line.turnId,
  );
  edit({ sources, lines, item, row, turn });
  return readRow(read, sources, lines);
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

test("a turn with two lines gives each of them by its role alone", () => {
  for (const [list, turns] of [
    [callerSegments, splitTurns],
    [environmentLines, soundTurns],
  ])
    assert.deepEqual(
      [...new Set(list.map(({ turnId }) => turnId))],
      Object.keys(turns),
    );
  const scriptOf = {
    ...Object.fromEntries(
      Object.keys(splitTurns).map((turnId) => [turnId, segmentScript]),
    ),
    utt_c06_01: environmentScript,
  };
  for (const [turnId, pieces] of Object.entries({
    ...splitTurns,
    ...soundTurns,
  })) {
    const rows = [...callerSegments, ...environmentLines].filter(
      (row) => row.turnId === turnId,
    );
    const [{ caseId }] = rows;
    const script = audioTurns.get(caseId).get(turnId).content_or_event;
    assert.equal(pieces.map((piece) => [piece].flat().at(-1)).join(""), script);
    let at = 0;
    const spans = [];
    for (const piece of pieces) {
      const words = [piece].flat().at(-1);
      const end = at + Array.from(words).length;
      if (Array.isArray(piece)) spans.push([...piece, at, end]);
      at = end;
    }
    assert.deepEqual(
      rows.map(({ scenario, role, start, end }) => [
        scenario,
        role,
        scriptOf[turnId](caseId, turnId, role),
        start,
        end,
      ]),
      spans,
    );
    for (const row of rows) {
      const spoken = scriptOf[turnId](caseId, turnId, row.role);
      assert.equal(row.scriptSha256, sha256(script));
      assert.equal(row.spokenSha256, sha256(spoken));
      assert.equal(
        synthesisInput("cases_86", caseId, turnId, row.role),
        spoken,
      );
      for (const source of [
        "procedural_noise",
        "voice_d2_live_provider_3752",
        "unknown",
      ])
        assert.equal(
          synthesisInput(source, caseId, turnId, row.role),
          undefined,
        );
    }
    // No role, another role, a scenario or another turn gives nothing.
    for (const role of [
      undefined,
      "",
      "caller ",
      "waiver",
      ...callerSegments
        .filter((row) => row.turnId !== turnId)
        .map((row) => row.role)
        .filter((role) => !rows.some((row) => row.role === role)),
    ])
      assert.equal(synthesisInput("cases_86", caseId, turnId, role), undefined);
  }
  for (const [caseId, turnId] of [
    ["VA-B05", "utt_b05_03"],
    ["VA-B01", "utt_b01_02"],
    ["VA-R05", "utt_r05_01"],
  ])
    for (const { role } of callerSegments) {
      assert.equal(segmentScript(caseId, turnId, role), undefined);
      assert.equal(synthesisInput("cases_86", caseId, turnId, role), undefined);
      assert.equal(
        synthesisInput("voice_d2_live_provider_3752", caseId, turnId, role),
        undefined,
      );
    }
});

test("a sound that is not the caller's is never one of the caller's lines", () => {
  const roles = environmentLines.map(({ role }) => role);
  for (const { caseId, turnId, role, actor, modality } of environmentLines) {
    const turn = audioTurns.get(caseId).get(turnId);
    assert.deepEqual([turn.actor_or_layer, turn.modality], [actor, modality]);
    assert.equal(actor, "caller_environment");
    assert.ok(environmentScript(caseId, turnId, role));
    // Nor when its own rows are given to the functions for the caller.
    for (const words of [
      callerScript(caseId, turnId),
      callerScript(caseId, turnId, { lines: environmentLines }),
      segmentScript(caseId, turnId, role),
      segmentScript(caseId, turnId, role, { segments: environmentLines }),
      synthesisInput("cases_86", caseId, turnId),
    ])
      assert.equal(words, undefined);
  }
  for (const { caseId, turnId, role } of [...callerLines, ...callerSegments])
    for (const other of [role, ...roles])
      assert.equal(environmentScript(caseId, turnId, other), undefined);
  // A row has to name who the case says is making the sound, and that is never
  // the caller, also when the row and the case agree on it.
  const caller = { actor: "caller", modality: "audio_speech" };
  const lines = callerSegments.map((row) => ({ ...row, ...caller }));
  for (const { caseId, turnId, role } of lines) {
    const turn = audioTurns.get(caseId).get(turnId);
    assert.deepEqual(
      [turn.actor_or_layer, turn.modality],
      [caller.actor, caller.modality],
    );
    assert.equal(environmentScript(caseId, turnId, role, { lines }), undefined);
  }
  for (const line of environmentLines)
    for (const edit of [
      ({ row }) => (row.actor = caller.actor),
      ({ row }) => (row.modality = caller.modality),
    ])
      assert.equal(withEdit(line, edit), undefined, line.role);
  // The quoted words are the caller's own, in the third call of the case.
  assert.equal(callerScript("VA-C06", "utt_c06_02"), expected.utt_c06_02[1]);
  assert.deepEqual(
    callerLines
      .filter(({ release }) => release !== undefined)
      .map(({ turnId, scenario, release }) => [turnId, scenario, release]),
    [["utt_c06_02", "quoted_speech", "open_readback"]],
  );
});

test("rows of one turn that swap places or share a role give no words", () => {
  for (const line of [...callerSegments, ...environmentLines]) {
    const partner = listOf(line).find(
      ({ turnId, role }) => turnId === line.turnId && role !== line.role,
    );
    for (const edit of [
      ({ lines, row }) => {
        lines.splice(lines.indexOf(row), 1);
        const at = lines.findIndex(
          ({ role, turnId }) =>
            role === partner.role && turnId === partner.turnId,
        );
        lines.splice(at + (row.start < lines[at].start ? 1 : 0), 0, row);
      },
      ({ row }) => (row.role = partner.role),
    ])
      for (const read of [line, partner])
        assert.equal(withEdit(line, edit, { read }), undefined, line.role);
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
    ({ turn }) =>
      (turn.actor_or_layer =
        turn.actor_or_layer === "caller" ? "caller_environment" : "caller"),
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
    // One bad row takes the other line of its turn with it.
    for (const line of [...callerSegments, ...environmentLines])
      for (const read of listOf(line).filter(
        ({ turnId }) => turnId === line.turnId,
      ))
        assert.equal(
          withEdit(line, edit, { read }),
          undefined,
          `${line.turnId} ${read.role} beside ${line.role}`,
        );
  });
}

test("a neighbouring turn with other words or another place refuses the line", () => {
  let checked = 0;
  for (const line of [...callerLines, ...callerSegments, ...environmentLines])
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

test("a turn that is a call of its own is spoken whole and holds no cue", () => {
  assert.deepEqual(
    wholeTurns.map(({ caseId, turnId, scenario }) => [
      caseId,
      turnId,
      scenario,
    ]),
    [["VA-B06", "utt_b06_01", "live_eta_and_fare"]],
  );
  for (const { caseId, turnId, step, scenario, scriptSha256 } of wholeTurns) {
    const item = cases.find(({ case_id }) => case_id === caseId);
    const turn = turnsOf(item).find((one) => one.step === step);
    const script = turn.content_or_event;
    assert.equal(turn.source_utterance_ref, turnId);
    assert.equal(sha256(script), scriptSha256);
    assert.doesNotMatch(script, /[（）()→]/u);
    assert.equal(synthesisInput("cases_86", caseId, turnId), script);
    // Its case has another call, and no other row speaks for this turn.
    const others = callerLines.filter((line) => line.caseId === caseId);
    assert.ok(others.length > 0);
    for (const line of others) assert.notEqual(line.scenario, scenario);
    for (const row of [...callerLines, ...callerSegments, ...environmentLines])
      assert.notEqual(row.turnId, turnId);
  }
});
