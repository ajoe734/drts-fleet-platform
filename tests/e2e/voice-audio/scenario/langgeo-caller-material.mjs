import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  callerScript,
  readsNumbers,
  synthesisInput,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { sha256 } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { describeAttempt, readCriteria } from "./speech-eligibility.mjs";

const casesFile = new URL(
  "../../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);
const fixtures = JSON.parse(readFileSync(casesFile)).cases;
const owner = "VCS-LANGGEOQA-001";
const scope = [
  "utt_m01_01",
  "utt_m02_01",
  "utt_m02_02",
  "utt_m03_01",
  "utt_m03_02",
  "utt_m04_01",
  "utt_m04_02",
  "utt_m06_01",
  "utt_m07_01",
  "utt_m07_02",
  "utt_m07_03",
  "utt_m08_01",
  "utt_m08_02",
  "utt_g02_01",
  "utt_g02_02",
  "utt_g06_01",
  "utt_g07_01",
  "utt_g09_01",
  "utt_g10_01",
];

// DEV-3 worker-criterion, spans/speech M02 and DEV-5 G09, verbatim.
// null means the whole sentence, never an empty list of required terms.
const required = {
  utt_m02_01: ["預約", "明天早上九點", "從示例火車站出發"],
  utt_g02_01: [
    "示例市中正路",
    "民生路口",
    "便當店前面",
    "不知道門牌幾號",
    "不知道東西南北",
  ],
  utt_g02_02: null,
  utt_g06_01: ["已經關門十年", "老阿嬤古早味冰店前面", "直接派車來"],
  utt_g07_01: [
    "家裡市話",
    "沒有智慧型手機",
    "不能傳定位",
    "示例農會超市對面郵局門口",
  ],
  utt_g09_01: ["示例文華路58號", "巷口路邊", "叫一般計程車"],
};

export function sourceRows(cases = fixtures) {
  const rows = [];
  const contexts = [];
  for (const item of cases) {
    const {
      case_id,
      reproducible_inputs,
      stratification,
      required_evidence_levels,
    } = item;
    for (const step of reproducible_inputs.turns_or_steps) {
      const turn_id = step.source_utterance_ref;
      if (!scope.includes(turn_id)) continue;
      assert.equal(item.full_acceptance_owner, owner);
      assert.equal(case_id, "VA-" + turn_id.slice(4, 7).toUpperCase());
      assert.equal(step.actor_or_layer, "caller");
      assert.equal(step.modality, "audio_speech");
      if (!contexts.includes(item)) contexts.push(item);
      const script = callerScript(case_id, turn_id, { sources: cases });
      assert.equal(
        script,
        synthesisInput("cases_86", case_id, turn_id),
        turn_id,
      );
      assert.equal(Boolean(script), Object.hasOwn(required, turn_id), turn_id);
      rows.push({
        case_id,
        turn_id,
        step: step.step,
        actor: step.actor_or_layer,
        original: step.content_or_event,
        original_sha256: sha256(step.content_or_event),
        stratification,
        required_evidence_levels,
        script: script ?? null,
        input_sha256: script ? sha256(script) : null,
      });
    }
  }
  assert.deepEqual(
    rows.map((row) => row.turn_id),
    scope,
    "scope_missing_duplicate_or_reordered",
  );
  // Includes other steps, branches, call setup, roles, evidence and strata.
  assert.equal(
    sha256(JSON.stringify(contexts)),
    "cdfdf64d36e2283907835ab663ba563df3cbc4c50c883a29909b7c5f5c7e1f56",
    "case_context_changed",
  );
  return rows;
}

const rows = sourceRows();
const criteria = readCriteria();
// Additional traditional characters present in these six scripts (OpenCC t2s).
criteria.rules.traditional_to_simplified +=
  "來来側侧傳传嬤嬷幾几會会東东發发經经華华計计話话農农郵邮關关別别無无";
criteria.turns = rows
  .filter((row) => row.script)
  .map(({ case_id, turn_id, input_sha256 }) => ({
    case_id,
    turn_id,
    input_sha256,
    required_terms: required[turn_id],
    ...(turn_id === "utt_g09_01" ? { house_number: "58" } : {}),
  }));

export function planAttempt(attempt) {
  const [turn_id, recipe, sid, count] = attempt.split(":");
  const turn = criteria.turns.find((turn) => turn.turn_id === turn_id);
  assert.ok(turn, "no_verified_mandarin_line");
  const voice = Number(sid),
    take = Number(count);
  assert.ok(
    Number.isSafeInteger(take) &&
      take > 0 &&
      attempt === `${turn_id}:${recipe}:${voice}:${take}`,
    "attempt_invalid",
  );
  const spec = describeAttempt(criteria, turn_id, recipe, voice);
  const { script, original_sha256, step } = rows.find(
    (row) => row.turn_id === turn_id,
  );
  assert.ok(
    readsNumbers(script, spec.synthesis.command),
    "number_rules_required",
  );
  return {
    turn,
    script,
    original_sha256,
    step,
    rules: criteria.rules,
    record: {
      attempt_id: `${turn_id}.${recipe}.v${voice}.${take}`,
      evidence_kind: "offline_two_recognizers",
      origin: "candidate",
      turn_id,
      ...spec,
      recipe,
      voice,
      take,
      stopped_early: false,
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [mode, ...attempts] = process.argv.slice(2);
  assert.equal(mode, "--plan");
  const { engines, recognizer_runtime } = criteria;
  console.log(
    JSON.stringify(
      { engines, recognizer_runtime, plans: attempts.map(planAttempt) },
      null,
      2,
    ),
  );
}
