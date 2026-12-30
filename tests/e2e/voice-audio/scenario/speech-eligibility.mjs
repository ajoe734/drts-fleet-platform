import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  synthesisInput,
  synthesisRecipe,
} from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  sha256,
  validateCorpus,
} from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";

// Decides which recordings of the 13 turns in speech-eligibility-criteria.json
// may stand for the caller's sentence. speech-eligibility-measure.py records
// what two recognisers heard. Only this file judges it, always from the raw
// text, so a record cannot bring its own verdict.

const CRITERIA = new URL("speech-eligibility-criteria.json", import.meta.url);
const MANIFEST = new URL(
  "../../../fixtures/voice-audio-e2e/manifest.json",
  import.meta.url,
);
const EVIDENCE_KIND = "offline_two_recognizers";
const RECORD_KEYS = [
  "attempt_id",
  "case_id",
  "criterion_sha256",
  "evidence_kind",
  "input_sha256",
  "measurements",
  "origin",
  "pcmu_sha256",
  "recipe",
  "source_commit",
  "stopped_early",
  "synthesis",
  "take",
  "turn_id",
  "voice",
  "wav_sha256",
];
const DIGITS = "零一二三四五六七八九";
const UNITS = { 十: 10, 百: 100, 千: 1000 };
const NUMERALS = "0-9零〇一二三四五六七八九十百千";
const isNumeral = (character) =>
  new RegExp(`^[${NUMERALS}]$`, "u").test(character);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const table = new WeakMap();

/** Drops punctuation and maps the traditional characters of these scripts. */
export function normalize({ rules }, text) {
  if (!table.has(rules)) {
    const pairs = [...rules.traditional_to_simplified];
    table.set(
      rules,
      new Map(pairs.flatMap((c, i) => (i % 2 ? [] : [[c, pairs[i + 1]]]))),
    );
  }
  return [...text.replace(/[^\p{L}\p{N}_]/gu, "")]
    .map((c) => table.get(rules).get(c) ?? c)
    .join("");
}

function numeralValue(run) {
  let total = 0;
  let current;
  for (const c of run) {
    if (c in UNITS) {
      total += (current ?? 1) * UNITS[c];
      current = undefined;
    } else {
      const digit = c === "〇" ? 0 : DIGITS.indexOf(c);
      current = (current ?? 0) * 10 + (digit === -1 ? Number(c) : digit);
    }
  }
  return String(total + (current ?? 0));
}

const foldNumerals = (text) =>
  text.replace(new RegExp(`[${NUMERALS}]+`, "gu"), numeralValue);

/** A phrase inside a longer number or time says something else: 十一位乘客, 九點半. */
function says(heard, term) {
  for (
    let at = heard.indexOf(term);
    at !== -1;
    at = heard.indexOf(term, at + 1)
  ) {
    const next = heard[at + term.length] ?? "";
    const longerNumber = isNumeral(term[0]) && isNumeral(heard[at - 1] ?? "");
    const longerTime =
      term.endsWith("点") && (next === "半" || isNumeral(next));
    if (!longerNumber && !longerTime) return true;
  }
  return false;
}

const count = (text, part) => text.split(part).length - 1;
const negations = (text) => text.match(/[不没别]/gu)?.length ?? 0;

const scriptOf = ({ case_id, turn_id }) =>
  synthesisInput("cases_86", case_id, turn_id);

// 20號之1 or 20號對面 is another place than 20號.
const HOUSE_NUMBER = new RegExp(
  `([${NUMERALS}]+)号(之|[${NUMERALS}]|对面|隔壁|旁边|附近)?`,
  "gu",
);

/** Whether the only house number heard is the one in the script. */
function readHouseNumber(heard, expected) {
  const spoken = [...heard.matchAll(HOUSE_NUMBER)];
  if (!spoken.length) return "missing";
  return spoken.every(
    ([, run, more]) => numeralValue(run) === expected && !more,
  )
    ? "right"
    : "wrong";
}

/** What one recogniser wrote at one position, against the frozen terms. */
export function judgeText(criteria, turn, text) {
  const script = normalize(criteria, scriptOf(turn));
  const heard = normalize(criteria, text);
  const terms = turn.required_terms?.map((term) => normalize(criteria, term));
  const missing = terms
    ? terms.filter((term) => !says(heard, term))
    : heard === script
      ? []
      : [script];
  const reasons = new Set();

  if (negations(heard) > negations(script)) reasons.add("negation_added");
  for (const term of missing) {
    const homophones = criteria.homophones.filter(
      ({ expected, heard: others }) =>
        term.includes(expected) &&
        count(heard, expected) < count(script, expected) &&
        others.some((other) => count(heard, other) > count(script, other)),
    );
    for (const { expected } of homophones) reasons.add(`homophone:${expected}`);
    if (negations(term) && heard.includes(term.replace(/[不没别]/gu, "")))
      reasons.add("negation_lost");
    if (!homophones.length) reasons.add("term_missing");
  }
  const houseNumber =
    turn.house_number && readHouseNumber(heard, turn.house_number);
  if (houseNumber && houseNumber !== "right")
    reasons.add(`house_number_${houseNumber}`);
  else if (houseNumber && !heard.includes(`${turn.house_number}号`))
    reasons.add("house_number_in_chinese_numerals");
  const refused =
    reasons.has("negation_added") || reasons.has("house_number_wrong");

  return {
    ok: missing.length === 0 && !refused,
    houseNumber,
    // The rule as first agreed. It ignores what else was heard, so this only
    // shows which recordings the refusals added here turned down.
    okByTermsAlone: terms
      ? terms.every((term) => heard.includes(term))
      : heard === script,
    exact: heard === script,
    reasons: [...reasons],
    heardTerms: (turn.required_terms ?? []).filter(
      (_, i) => !missing.includes(terms[i]),
    ),
    // For reading only. 二十號 for 20號 never adds to `ok`.
    okIfNumeralsWereEqual:
      !refused &&
      (terms ?? [script]).every((term) =>
        says(foldNumerals(heard), foldNumerals(term)),
      ),
  };
}

/** Changing the sentence, a term, a threshold or a recogniser changes this. */
export function criterionSha256({ rules, engines, recognizer_runtime }, turn) {
  return sha256(
    JSON.stringify([
      rules.positions_ms,
      rules.minimum_positions,
      rules.whole_sentence_max_characters,
      rules.traditional_to_simplified,
      Object.keys(engines)
        .sort()
        .map((name) => [
          name,
          engines[name].model_sha256,
          engines[name].tokens_sha256,
          engines[name].options,
        ]),
      recognizer_runtime,
      turn.turn_id,
      turn.case_id,
      turn.input_sha256,
      turn.required_terms,
      turn.house_number ?? null,
    ]),
  );
}

export function readCriteria(bytes = readFileSync(CRITERIA)) {
  const criteria = JSON.parse(bytes);
  check(criteria.schema_version === "1.0.0", "criteria_version_unknown");
  const ids = criteria.turns.map(({ turn_id }) => turn_id);
  check(new Set(ids).size === ids.length, "criteria_turn_duplicated");
  for (const turn of criteria.turns) {
    const text = scriptOf(turn);
    check(
      text && sha256(text) === turn.input_sha256,
      `criteria_script_changed:${turn.turn_id}`,
    );
    const script = normalize(criteria, text);
    const short = script.length <= criteria.rules.whole_sentence_max_characters;
    check(
      short
        ? turn.required_terms === null
        : turn.required_terms?.length > 0 &&
            turn.required_terms.every((term) => text.includes(term)),
      `criteria_terms_invalid:${turn.turn_id}`,
    );
  }
  return criteria;
}

function turnOf(criteria, turnId) {
  const turn = criteria.turns.find(({ turn_id }) => turn_id === turnId);
  check(turn, `turn_unknown:${turnId}`);
  return turn;
}

/** The generator command that the corpus would register for a recipe. */
export function describeAttempt(criteria, turnId, recipe, voice) {
  const turn = turnOf(criteria, turnId);
  check(Object.hasOwn(criteria.recipes, recipe), `recipe_unknown:${recipe}`);
  check(
    Number.isInteger(voice) && voice >= 3 && voice <= 102,
    `voice_not_mandarin:${voice}`,
  );
  const synthesis = synthesisRecipe({
    kokoroVoice: voice,
    kokoroArgs: criteria.recipes[recipe].extra_args,
  });
  for (const [name, hash] of Object.entries(synthesis.rule_files ?? {}))
    check(criteria.recipe_files[name] === hash, `recipe_file_unpinned:${name}`);
  return {
    case_id: turn.case_id,
    input_sha256: turn.input_sha256,
    criterion_sha256: criterionSha256(criteria, turn),
    synthesis,
  };
}

export function judgeRecord(criteria, record) {
  const id = record?.attempt_id;
  check(
    isDeepStrictEqual(Object.keys(record ?? {}).sort(), RECORD_KEYS),
    `record_fields_invalid:${id}`,
  );
  check(record.evidence_kind === EVIDENCE_KIND, `evidence_kind_invalid:${id}`);
  const turn = turnOf(criteria, record.turn_id);
  check(
    record.criterion_sha256 === criterionSha256(criteria, turn) &&
      record.input_sha256 === turn.input_sha256 &&
      record.case_id === turn.case_id,
    `criterion_mismatch:${id}`,
  );
  check(
    /^[0-9a-f]{64}$/u.test(record.wav_sha256) &&
      /^[0-9a-f]{64}$/u.test(record.pcmu_sha256) &&
      /^[0-9a-f]{40}$/u.test(record.source_commit),
    `record_hash_invalid:${id}`,
  );
  if (record.origin === "candidate") {
    const { synthesis } = describeAttempt(
      criteria,
      record.turn_id,
      record.recipe,
      record.voice,
    );
    check(
      isDeepStrictEqual(record.synthesis, synthesis),
      `synthesis_mismatch:${id}`,
    );
  } else {
    check(
      record.origin === "corpus" &&
        record.recipe === null &&
        record.voice === null &&
        record.synthesis === null,
      `origin_invalid:${id}`,
    );
  }

  const { positions_ms: positions, minimum_positions: minimum } =
    criteria.rules;
  const names = Object.keys(criteria.engines).sort();
  check(
    isDeepStrictEqual(Object.keys(record.measurements).sort(), names),
    `recognizers_invalid:${id}`,
  );
  const engines = {};
  for (const name of names) {
    const runs = record.measurements[name];
    // A run that stopped early may only be a prefix of the fixed positions.
    check(
      Array.isArray(runs) &&
        isDeepStrictEqual(
          runs.map(({ position_ms }) => position_ms),
          positions.slice(0, runs.length),
        ) &&
        runs.every(({ text }) => typeof text === "string"),
      `positions_invalid:${id}:${name}`,
    );
    const results = runs.map(({ text }) => judgeText(criteria, turn, text));
    const reasons = {};
    for (const reason of results.flatMap(({ reasons }) => reasons))
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    engines[name] = {
      measured: runs.length,
      passed: results.filter(({ ok }) => ok).length,
      exact: results.filter(({ exact }) => exact).length,
      passed_by_terms_alone: results.filter(
        ({ okByTermsAlone }) => okByTermsAlone,
      ).length,
      passed_if_numerals_were_equal: results.filter(
        ({ okIfNumeralsWereEqual }) => okIfNumeralsWereEqual,
      ).length,
      reasons,
      ...(turn.house_number
        ? {
            house_number: Object.fromEntries(
              ["right", "missing", "wrong"].map((read) => [
                read,
                results.filter(({ houseNumber }) => houseNumber === read)
                  .length,
              ]),
            ),
          }
        : {}),
      ...(turn.required_terms
        ? {
            heard_terms: Object.fromEntries(
              turn.required_terms.map((term) => [
                term,
                results.filter(({ heardTerms }) => heardTerms.includes(term))
                  .length,
              ]),
            ),
          }
        : {}),
    };
  }
  const all = Object.values(engines);
  const complete = all.every(({ measured }) => measured === positions.length);
  check(record.stopped_early === !complete, `positions_incomplete:${id}`);
  check(
    complete ||
      all.some(
        ({ measured, passed }) =>
          measured - passed > positions.length - minimum,
      ),
    `stopped_before_result_was_certain:${id}`,
  );
  return {
    attempt_id: id,
    turn_id: record.turn_id,
    origin: record.origin,
    recipe: record.recipe,
    voice: record.voice,
    synthesis: record.synthesis,
    source_commit: record.source_commit,
    wav_sha256: record.wav_sha256,
    pcmu_sha256: record.pcmu_sha256,
    complete,
    eligible: complete && all.every(({ passed }) => passed >= minimum),
    engines,
  };
}

const lowest = ({ engines }, field = "passed") =>
  Math.min(...Object.values(engines).map((engine) => engine[field]));
const total = ({ engines }, field = "passed") =>
  Object.values(engines).reduce((sum, engine) => sum + engine[field], 0);
/** Share of the required terms heard, to tell apart recordings that all fail. */
const termShare = ({ engines }) => {
  const counts = Object.values(engines).flatMap(({ heard_terms, measured }) =>
    Object.values(heard_terms ?? {}).map((heard) => [heard, measured]),
  );
  const sum = (index) => counts.reduce((acc, row) => acc + row[index], 0);
  return sum(1) ? sum(0) / sum(1) : 0;
};
/** How often recordings said the house number, with and without number rules. */
function houseNumberReading(attempts) {
  const tally = (group) => {
    const counts = { recordings: group.length, right: 0, missing: 0, wrong: 0 };
    for (const { house_number } of group.flatMap(({ engines }) =>
      Object.values(engines),
    ))
      for (const [read, n] of Object.entries(house_number)) counts[read] += n;
    return counts;
  };
  const ruled = ({ synthesis }) => synthesis?.rule_files !== undefined;
  return {
    with_number_rules: tally(attempts.filter(ruled)),
    without_number_rules: tally(attempts.filter((x) => !ruled(x))),
  };
}
const byResult = (field) => (a, b) =>
  lowest(b, field) - lowest(a, field) ||
  total(b, field) - total(a, field) ||
  termShare(b) - termShare(a) ||
  a.attempt_id.localeCompare(b.attempt_id);

/**
 * One row per turn. Other turns in the corpus are ignored, so clips can be
 * added without touching the records. A replaced clip keeps none of the old
 * clip's results, because a result belongs to one PCMU hash.
 *
 * @param readAudio Returns { wav, pcmu } of a judged attempt, or undefined.
 */
export function buildReport({ criteria, records, utterances, readAudio }) {
  const judged = records.map((record) => judgeRecord(criteria, record));
  for (const field of ["attempt_id", "pcmu_sha256"]) {
    const seen = new Set();
    for (const attempt of judged) {
      check(!seen.has(attempt[field]), `${field}_duplicated:${attempt[field]}`);
      seen.add(attempt[field]);
    }
  }
  for (const attempt of judged.filter(({ eligible }) => eligible)) {
    const audio = readAudio(attempt);
    check(audio, `eligible_audio_missing:${attempt.attempt_id}`);
    check(
      sha256(audio.wav) === attempt.wav_sha256 &&
        sha256(audio.pcmu) === attempt.pcmu_sha256 &&
        transcodeWavToPcmu(audio.wav).bytes.equals(audio.pcmu),
      `eligible_audio_mismatch:${attempt.attempt_id}`,
    );
  }

  const turns = criteria.turns.map((turn) => {
    const attempts = judged.filter(({ turn_id }) => turn_id === turn.turn_id);
    check(attempts.length, `turn_not_measured:${turn.turn_id}`);
    const registered = utterances.filter(
      ({ turn_id, source_type }) =>
        turn_id === turn.turn_id && source_type === "synthetic_tts",
    );
    check(registered.length === 1, `registered_clip_invalid:${turn.turn_id}`);
    const pcmu = registered[0].transcoded.sha256;
    const current = attempts.find(({ pcmu_sha256 }) => pcmu_sha256 === pcmu);
    const adoptable = attempts
      .filter(({ eligible, origin }) => eligible && origin === "candidate")
      .sort(byResult("passed"));
    const reasons = {};
    for (const { engines } of attempts)
      for (const engine of Object.values(engines))
        for (const [reason, n] of Object.entries(engine.reasons))
          reasons[reason] = (reasons[reason] ?? 0) + n;
    const positions = attempts.reduce(
      (sum, attempt) => sum + total(attempt, "measured"),
      0,
    );
    const closest = [...attempts].sort(byResult("passed"))[0];
    const numerals = [...attempts].sort(
      byResult("passed_if_numerals_were_equal"),
    )[0];
    return {
      turn_id: turn.turn_id,
      case_id: turn.case_id,
      input_sha256: turn.input_sha256,
      criterion_sha256: criterionSha256(criteria, turn),
      status: current?.eligible
        ? "registered_clip_eligible"
        : adoptable.length
          ? "candidate_eligible"
          : "gap",
      registered_clip: {
        wav_sha256: registered[0].original.sha256,
        pcmu_sha256: pcmu,
        measured: current !== undefined,
        ...(current ? { engines: current.engines } : {}),
      },
      adoptable,
      refused_only_by_stricter_checks: attempts
        .filter(
          (attempt) =>
            attempt.complete &&
            !attempt.eligible &&
            lowest(attempt, "passed_by_terms_alone") >=
              criteria.rules.minimum_positions,
        )
        .map(({ attempt_id }) => attempt_id),
      attempts: attempts.length,
      complete_attempts: attempts.filter(({ complete }) => complete).length,
      positions,
      reasons,
      closest: {
        attempt_id: closest.attempt_id,
        engines: closest.engines,
      },
      ...(turn.house_number
        ? {
            house_number_reading: houseNumberReading(attempts),
            numeral_diagnostic: {
              counts_toward_eligibility: false,
              attempt_id: numerals.attempt_id,
              passed_if_numerals_were_equal: Object.fromEntries(
                Object.entries(numerals.engines).map(([name, engine]) => [
                  name,
                  engine.passed_if_numerals_were_equal,
                ]),
              ),
            },
          }
        : {}),
    };
  });
  const tally = (status) =>
    turns.filter((turn) => turn.status === status).length;
  return {
    evidence_kind: EVIDENCE_KIND,
    // Offline speech input only. No call, provider or person was involved.
    counts_as_d2_or_d3: false,
    summary: {
      turns: turns.length,
      registered_clip_eligible: tally("registered_clip_eligible"),
      candidate_eligible: tally("candidate_eligible"),
      gap: tally("gap"),
      attempts: judged.length,
    },
    turns,
  };
}

/** Reads <attempt>.json with its .wav and .ulaw next to it. */
export async function reportFromFiles({ records: directory, manifest }) {
  const manifestUrl = manifest
    ? pathToFileURL(realpathSync(manifest))
    : MANIFEST;
  const { utterances, ...rest } = JSON.parse(readFileSync(manifestUrl));
  const assetRoot = fileURLToPath(new URL(".", manifestUrl));
  await validateCorpus({ utterances, ...rest }, { assetRoot });
  const records = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const record = JSON.parse(readFileSync(join(directory, name)));
      check(
        `${record.attempt_id}.json` === name,
        `record_name_invalid:${name}`,
      );
      return record;
    });
  const read = (wav, pcmu) =>
    existsSync(wav) && existsSync(pcmu)
      ? { wav: readFileSync(wav), pcmu: readFileSync(pcmu) }
      : undefined;
  return buildReport({
    criteria: readCriteria(),
    records,
    utterances,
    readAudio: ({ attempt_id, pcmu_sha256 }) => {
      const clip = utterances.find(
        ({ transcoded }) => transcoded.sha256 === pcmu_sha256,
      );
      return clip
        ? read(
            join(assetRoot, clip.original.location),
            join(assetRoot, clip.transcoded.location),
          )
        : read(
            join(directory, `${attempt_id}.wav`),
            join(directory, `${attempt_id}.ulaw`),
          );
    },
  });
}

async function main(args) {
  if (args[0] === "--describe") {
    const criteria = readCriteria();
    const [, turnId, recipe, voice] = args;
    const turn = turnOf(criteria, turnId);
    console.log(
      JSON.stringify({
        script: scriptOf(turn),
        turn,
        rules: criteria.rules,
        runtime: criteria.recognizer_runtime,
        engines: criteria.engines,
        ...(recipe
          ? describeAttempt(criteria, turnId, recipe, Number(voice))
          : {
              case_id: turn.case_id,
              input_sha256: turn.input_sha256,
              criterion_sha256: criterionSha256(criteria, turn),
              synthesis: null,
            }),
      }),
    );
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      records: { type: "string" },
      manifest: { type: "string" },
      out: { type: "string" },
      "require-eligible": { type: "boolean", default: false },
    },
  });
  check(values.records, "usage: speech-eligibility.mjs --records <directory>");
  const report = await reportFromFiles(values);
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeFileSync(values.out, text, { flag: "wx" });
  for (const row of report.turns)
    console.log(
      [
        row.turn_id,
        row.status,
        row.adoptable[0]?.attempt_id ?? "-",
        `attempts=${row.attempts}`,
        ...Object.entries(row.closest.engines).map(
          ([name, { passed, measured }]) => `${name}=${passed}/${measured}`,
        ),
        Object.keys(row.reasons).sort().join(","),
      ].join("\t"),
    );
  console.log(JSON.stringify(report.summary));
  if (values["require-eligible"] && report.summary.gap) process.exitCode = 2;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
