import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  audioTurns,
  readsNumbers,
  synthesisInput,
  ttsSeeds,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import {
  criterionSha256,
  describeAttempt,
  readCriteria,
} from "./speech-eligibility.mjs";

const corpusRoot = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", corpusRoot)));
const control = "utt_g01_01";
const request = "utt_b01_01";
const refusal = "utt_c12_01";

// Voice of the same caller's kept turn. C03 and G04 have no Kokoro anchor.
// Each entry is one take of the UNCHANGED script. The two number trials vary
// pacing independently of the number FST that keeps 10 and 20 audible.
const addresses = ["rules+slow-1.1", "rules+pause-2"];
const trials = {
  [request]: [68, ...addresses, "rules+slow-1.15+pause-1"],
  [refusal]: [68, "slow-1.05", "pause-2", "slow-1.2+pause-1"],
  utt_b02_01: [68, ...addresses],
  utt_b03_01: [52, "slow-1.1", "pause-2"],
  utt_c02_01: [68, ...addresses],
  utt_c03_01: [68, "slow-1.1", "pause-1"],
  utt_c03_02: [68, "slow-1.2", "slow-1.05+pause-1", "slow-1.3+pause-2"],
  utt_g01_02: [93, "slow-1.1", "pause-2"],
  utt_g04_01: [93, "slow-1.1", "pause-1"],
  utt_g05_01: [3, "slow-1.15", "pause-2"],
  utt_l01_01: [63, "slow-1.1", "pause-2"],
  utt_l01_02: [63, ...addresses],
};

function check(condition, code) {
  if (!condition) throw new Error(code);
}

// Add synthesis combinations in memory only. No new flags, lexicons, rules,
// terms or recogniser settings. criterionSha256 must stay identical.
function repairCriteria() {
  const fixed = readCriteria();
  const recipes = { ...fixed.recipes };
  for (const [, ...names] of Object.values(trials))
    for (const name of names)
      if (!recipes[name])
        recipes[name] = {
          extra_args: name
            .split("+")
            .flatMap((part) => fixed.recipes[part].extra_args),
        };
  return { ...fixed, recipes };
}

function registered(id) {
  const rows = manifest.utterances.filter(
    (row) => row.turn_id === id && row.source_type === "synthetic_tts",
  );
  check(rows.length === 1, `registered_clip_invalid:${id}`);
  return rows[0];
}

/** Only the existing dev_tuning synthetic caller, never a holdout or an overlay. */
export function measurementPlan() {
  const criteria = repairCriteria();
  const ids = [...Object.keys(trials), control];
  check(
    isDeepStrictEqual(
      ids.toSorted(),
      criteria.turns.map((t) => t.turn_id).sort(),
    ),
    "turn_set_changed",
  );
  const originals = [];
  const candidates = [];
  for (const id of ids) {
    const turn = criteria.turns.find((t) => t.turn_id === id);
    const clip = registered(id);
    const script = synthesisInput("cases_86", turn.case_id, id);
    const step = audioTurns.get(turn.case_id)?.get(id);
    check(
      clip.case_id === turn.case_id &&
        clip.source_ref === "cases_86" &&
        clip.partition === "dev_tuning" &&
        clip.language_stratum === "cmn_tw_mandarin" &&
        clip.rights.status === "synthetic_test_only" &&
        clip.rights.license === "internal_repo_synthetic_test_only_no_pii" &&
        step?.actor_or_layer === "caller" &&
        step.content_or_event === script &&
        sha256(script) === clip.synthesis.input_sha256 &&
        clip.synthesis.input_sha256 === turn.input_sha256,
      `unauthorised_source:${id}`,
    );
    const base = {
      turn_id: id,
      case_id: turn.case_id,
      input_sha256: turn.input_sha256,
      criterion_sha256: criterionSha256(criteria, turn),
    };
    originals.push({
      script,
      turn,
      original: clip.original,
      transcoded: clip.transcoded,
      record: {
        ...base,
        attempt_id: `${id}.clip.${clip.transcoded.sha256.slice(0, 8)}`,
        origin: "corpus",
        recipe: null,
        voice: null,
        take: null,
        synthesis: null,
      },
    });
    if (id === control) continue;
    const [voice, ...recipes] = trials[id];
    for (const seed of ttsSeeds.filter(
      (s) => s.caseId === turn.case_id && s.kokoroVoice,
    ))
      check(seed.kokoroVoice === voice, `caller_voice_changed:${id}`);
    for (const recipe of recipes) {
      const { synthesis } = describeAttempt(criteria, id, recipe, voice);
      check(readsNumbers(script, synthesis.command), `numbers_skipped:${id}`);
      candidates.push({
        script,
        turn,
        record: {
          ...base,
          attempt_id: `${id}.${recipe}.v${voice}.1`,
          origin: "candidate",
          recipe,
          voice,
          take: 1,
          synthesis,
        },
      });
    }
  }
  return {
    originals,
    candidates,
    rules: criteria.rules,
    engines: criteria.engines,
    runtime: criteria.recognizer_runtime,
  };
}

async function main() {
  await validateCorpus(manifest);
  check(process.argv[2] === "--plan", "use --plan");
  console.log(JSON.stringify(measurementPlan()));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await main();
