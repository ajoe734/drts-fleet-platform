import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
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
import { transcodeWavToPcmu } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { bookingMaterials } from "../compose/booking-caller.mjs";
import { loadSmokePlan } from "../compose/smoke-plan.mjs";
import { fixtureFor, fixtureSha256 } from "../evidence/format.mjs";
import {
  LISTENING_RULE,
  TIMEOUT_VARIANT,
  TRIGGER_ROWS,
  loadTriggers,
  triggerRows,
  triggerText,
} from "./audio-triggers.mjs";
import {
  buildReport,
  criterionSha256,
  describeAttempt,
  judgeRecord,
  judgeText,
  normalize,
  readCriteria,
} from "./speech-eligibility.mjs";
import { compileAllCases, indexPlaybackAssets } from "./timeline.mjs";
import { HANGUP_BASES, executeTriggers } from "./trigger-execution.mjs";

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

// Discover every consumer, including the independent R04 fault variant. Never
// reinterpret the calibration recordings under the same case/turn as current.
const borrowed = triggerRows().filter(({ id }) =>
  TRIGGER_ROWS[id].roles.some(
    ({ source }) => source.kind === "corpus" && source.turn === request,
  ),
);
const listening = JSON.parse(
  readFileSync(new URL("trigger-audio/manifest.json", import.meta.url)),
).corpus_listening;

/** Compare an individual use with the row that requested it, including the
 * conditions of the OTHER roles. A matching request digest alone is insufficient. */
export function checkTriggerUse(id, plan) {
  const row = borrowed.find((item) => item.id === id);
  const expected = TRIGGER_ROWS[id];
  check(
    row &&
      plan.case_id === id &&
      plan.kind === row.kind &&
      plan.reference_case_id === row.reference_case_id &&
      plan.transport_only === false &&
      plan.ending === expected.ending &&
      plan.detour === null,
    `wrong_trigger:${id}`,
  );
  check(plan.turns.length === expected.roles.length, `incomplete_roles:${id}`);
  for (const [index, role] of expected.roles.entries()) {
    const got = plan.turns[index];
    const key = role.key;
    check(
      Object.entries(role).every(([k, v]) => isDeepStrictEqual(got[k], v)),
      `wrong_role:${key}`,
    );
    const clip = registered(role.source.turn);
    const digest = clip.transcoded.sha256;
    const score = listening[digest];
    check(
      role.source.kind === "corpus" &&
        role.source.case_id === clip.case_id &&
        got.text_sha256 === sha256(triggerText(role.source)) &&
        got.wav_sha256 === clip.original.sha256 &&
        got.pcmu_sha256 === digest &&
        score?.case_id === clip.case_id &&
        score.turn === clip.turn_id &&
        isDeepStrictEqual(got.listening, score),
      `wrong_clip:${key}`,
    );
    if (role.role === "request") {
      check(
        !got.recognisable && !got.media && clip.turn_id === request,
        `blocked_request_released:${id}`,
      );
    } else {
      check(
        got.recognisable && got.media?.transcoded_sha256 === digest,
        `companion_unavailable:${key}`,
      );
    }
  }
  check(
    isDeepStrictEqual(plan.missing, [
      { case_id: id, role: "request", reason: "clip_not_recognisable" },
    ]),
    `unexpected_gaps:${id}`,
  );
}

export async function triggerEvidence() {
  check(
    isDeepStrictEqual(
      borrowed.map((row) => row.id).sort(),
      ["VA-H09", "VA-R09", "VA-S05", TIMEOUT_VARIANT].sort(),
    ),
    "request_consumers_changed",
  );
  const library = await loadTriggers({ env: {} });
  const uses = [];
  for (const { id } of borrowed) {
    const plan = await library.prepare(id);
    checkTriggerUse(id, plan);
    // The real executor must stop BEFORE subscribing, scheduling or sending.
    const forbidden = () => {
      throw new Error(`unexpected_call:${id}`);
    };
    const stopped = await executeTriggers({
      plan,
      callIdHash: sha256(id),
      timeoutMs: 1000,
      source: { subscribe: forbidden },
      clock: { at: forbidden },
      send: forbidden,
      hangupBasis: HANGUP_BASES.COMMITTED,
      hashId: sha256,
    });
    check(
      stopped.reason === "missing_material" &&
        !stopped.commands.length &&
        isDeepStrictEqual(stopped.gaps, plan.missing),
      `request_not_blocked:${id}`,
    );
    uses.push({
      case_id: id,
      reference_case_id: plan.reference_case_id,
      kind: plan.kind,
      ending: plan.ending,
      roles: plan.turns,
      missing: plan.missing,
      reason: stopped.reason,
      commands: stopped.commands.length,
      probes: plan.probes,
    });
  }
  const linked = new Set(
    uses.flatMap(({ roles }) => roles.map(({ source }) => source.turn)),
  );
  const corpus_listening = Object.entries(listening)
    .filter(([, row]) => linked.has(row.turn))
    .map(([pcmu_sha256, row]) => ({
      ...row,
      pcmu_sha256,
      current: registered(row.turn).transcoded.sha256 === pcmu_sha256,
      consumers: uses.flatMap(({ roles }) =>
        roles
          .filter(({ pcmu_sha256: digest }) => digest === pcmu_sha256)
          .map(({ key }) => key),
      ),
    }));
  return { uses, corpus_listening };
}

/** Join the direct steps, smoke obligations and the booking caller's refusal
 * branch without inserting a candidate in the registered playback index. */
export async function usage() {
  const smoke = loadSmokePlan();
  const { rows, playbackAssets } = await bookingMaterials(manifest);
  const index = indexPlaybackAssets(playbackAssets.filter((a) => a.turn_id));
  const cases = compileAllCases(index);
  const direct = measurementPlan().originals.map(({ turn }) => {
    const { turn_id, case_id } = turn;
    const clip = registered(turn_id);
    const compiled = cases.find((c) => c.case_id === case_id);
    const step = compiled.steps.find((s) => s.turn_id === turn_id);
    check(
      step?.actor_or_layer === "caller" &&
        step.media?.original_sha256 === clip.original.sha256 &&
        step.media?.transcoded_sha256 === clip.transcoded.sha256,
      `wrong_direct_clip:${turn_id}`,
    );
    const { session_setup } = fixtureFor(case_id).reproducible_inputs;
    return {
      case_id,
      turn_id,
      step: step.step,
      actor: step.actor_or_layer,
      session_setup,
      speaker_id: clip.speaker_id,
      recording_session_id: clip.recording_session_id,
      synthesis: clip.synthesis,
      original: clip.original,
      transcoded: clip.transcoded,
      overlays: step.media.overlays,
      gaps: compiled.gaps,
      sequence: compiled.steps.map((s) => s.event_ref ?? s.turn_id),
    };
  });
  const triggers = await triggerEvidence();
  const ids = new Set([...direct, ...triggers.uses].map((s) => s.case_id));
  const booking = rows.filter((r) => r.origin === "original_case_turn");
  for (const [branch, id] of [
    ["request", request],
    ["confirm", "utt_b01_02"],
    ["reject", refusal],
  ]) {
    const row = booking.find((r) => r.branch === branch);
    const clip = registered(id);
    check(
      row?.media?.turn_id === id &&
        row.media.original_sha256 === clip.original.sha256 &&
        row.media.transcoded_sha256 === clip.transcoded.sha256,
      `wrong_booking_clip:${branch}`,
    );
  }
  return {
    fixture_sha256: fixtureSha256,
    direct,
    ...triggers,
    booking,
    smoke: smoke.flatMap(({ order, id, cases, variants, checks }) => {
      const selected = [...cases, ...variants].filter((r) =>
        ids.has(r.case_id ?? r.id),
      );
      return selected.length ? [{ order, id, checks, selected }] : [];
    }),
  };
}

// Diagnostic counts only. A correctly spoken number in Chinese numerals
// does not satisfy the address, and one 示例 cannot cover both stops.
function literalCounts(item, measurements, engines) {
  const criteria = readCriteria();
  const words = ["示例", "訂"].filter((w) => item.script.includes(w));
  const counts = {};
  for (const word of words) {
    const count = (text) =>
      normalize(criteria, text).split(normalize(criteria, word)).length - 1;
    const required = count(item.script);
    counts[word] = { required };
    for (const [name, rows] of Object.entries(measurements))
      counts[word][name] = rows.filter(
        ({ text }) => count(text) === required,
      ).length;
  }
  if (item.turn.house_number) {
    const number = { required: 1 };
    for (const [name, result] of Object.entries(engines))
      number[name] =
        result.house_number.right -
        (result.reasons.house_number_in_chinese_numerals ?? 0);
    counts[item.turn.house_number + "號"] = number;
  }
  return counts;
}

/** Also check every REJECTED take. buildReport normally only requires the
 * accepted files to be retained. A hash from a different take is not a score. */
export function verifyRecording(expected, record, audio, source) {
  check(
    record.source_commit === source &&
      Object.entries(expected.record).every(([key, value]) =>
        isDeepStrictEqual(value, record[key]),
      ),
    `wrong_attempt:${expected.record.attempt_id}`,
  );
  const judged = judgeRecord(repairCriteria(), record);
  check(judged.complete, `incomplete_measurement:${judged.attempt_id}`);
  if (expected.original) {
    check(
      judged.wav_sha256 === expected.original.sha256 &&
        judged.pcmu_sha256 === expected.transcoded.sha256,
      `stale_original:${judged.attempt_id}`,
    );
  } else {
    check(
      !manifest.utterances.some(
        (clip) =>
          clip.original.sha256 === judged.wav_sha256 ||
          clip.transcoded.sha256 === judged.pcmu_sha256,
      ),
      `reused_clip:${judged.attempt_id}`,
    );
  }
  check(
    sha256(audio.wav) === judged.wav_sha256 &&
      sha256(audio.pcmu) === judged.pcmu_sha256 &&
      transcodeWavToPcmu(audio.wav).bytes.equals(audio.pcmu),
    `audio_mismatch:${judged.attempt_id}`,
  );
  return {
    ...judged,
    literal_counts: literalCounts(
      expected,
      record.measurements,
      judged.engines,
    ),
  };
}

function listeningEntry({ turn_id, engines, eligible }) {
  const entry = {
    case_id: registered(turn_id).case_id,
    turn: turn_id,
    paddings: engines.Paraformer.measured,
    paraformer: engines.Paraformer.passed,
    sense_voice: engines.SenseVoice.passed,
  };
  // New hashes are never inserted into the trigger manifest. Check that
  // its own listening rule and the formal verdict agree for this exact take.
  const { recognisers, paddings, required } = LISTENING_RULE;
  check(
    entry.paddings === paddings &&
      engines.SenseVoice.measured === paddings &&
      recognisers.every((name) => entry[name] >= required) === eligible,
    "trigger_listening_rule_mismatch",
  );
  return entry;
}

// A mix is a diagnostic of playback only. It has its own provenance, audio
// and transcript, and never enters buildReport or competes with the dry clip.
export function verifyOverlay(dry, noise, mix, audio, source) {
  const criteria = readCriteria();
  const turn = criteria.turns.find((t) => t.turn_id === "utt_l01_01");
  check(
    mix.diagnostic_only === true &&
      mix.source_commit === source &&
      mix.turn_id === turn.turn_id &&
      dry.turn_id === turn.turn_id &&
      mix.criterion_sha256 === criterionSha256(criteria, turn) &&
      mix.speech_pcmu === dry.pcmu_sha256 &&
      mix.noise_pcmu === noise &&
      mix.pcmu_sha256 !== dry.pcmu_sha256 &&
      mix.pcmu_sha256 === sha256(audio.pcmu) &&
      mix.wav_sha256 === sha256(audio.wav) &&
      transcodeWavToPcmu(audio.wav).bytes.equals(audio.pcmu),
    "overlay_mismatch",
  );
  const { measurements, ...diagnostic } = mix;
  const engines = Object.keys(criteria.engines).sort();
  check(
    isDeepStrictEqual(Object.keys(measurements).sort(), engines),
    "overlay_engines",
  );
  diagnostic.passed = {};
  for (const name of engines) {
    const rows = measurements[name];
    check(
      isDeepStrictEqual(
        rows.map((r) => r.position_ms),
        criteria.rules.positions_ms,
      ) && rows.every((r) => typeof r.text === "string"),
      "overlay_positions",
    );
    diagnostic.passed[name] = rows.filter(
      (r) => judgeText(criteria, turn, r.text).ok,
    ).length;
  }
  return diagnostic;
}

export async function reportFromDirectory(
  directory,
  source,
  overlay,
  overlaySource,
) {
  check(
    overlay ? /^[a-f0-9]{40}$/u.test(overlaySource) : !overlaySource,
    "overlay_source_required_with_overlay",
  );
  const plan = measurementPlan();
  const items = [...plan.originals, ...plan.candidates];
  const expected = items.flatMap(({ record: r }) =>
    (r.origin === "corpus" ? ["json"] : ["json", "wav", "ulaw"]).map(
      (ext) => `${r.attempt_id}.${ext}`,
    ),
  );
  check(
    isDeepStrictEqual(readdirSync(directory).sort(), expected.sort()),
    "unexpected_record_set",
  );
  const read = (path) => {
    check(lstatSync(path).isFile(), "not_regular_file");
    return readFileSync(path);
  };
  const evidence = await usage();
  const audio = new Map();
  const records = [];
  const attempts = [];
  const inputDigests = [];
  for (const item of items) {
    const id = item.record.attempt_id;
    const path = join(directory, id);
    const bytes = read(path + ".json");
    inputDigests.push([id, sha256(bytes)]);
    const record = JSON.parse(bytes);
    const files = item.original
      ? {
          wav: read(new URL(item.original.location, corpusRoot)),
          pcmu: read(new URL(item.transcoded.location, corpusRoot)),
        }
      : { wav: read(path + ".wav"), pcmu: read(path + ".ulaw") };
    const result = verifyRecording(item, record, files, source);
    const direct = evidence.direct.find((r) => r.turn_id === result.turn_id);
    result.direct_use = {
      case_id: direct.case_id,
      step: direct.step,
      actor: direct.actor,
    };
    result.booking_branches = evidence.booking
      .filter((r) => r.media.turn_id === result.turn_id)
      .map((r) => r.branch);
    if (overlay && direct.overlays.length) {
      const path = join(overlay, id);
      check(direct.overlays.length === 1, "unexpected_overlay");
      result.overlay = verifyOverlay(
        result,
        direct.overlays[0].transcoded_sha256,
        JSON.parse(read(path + ".json")),
        { wav: read(path + ".wav"), pcmu: read(path + ".ulaw") },
        overlaySource,
      );
    }
    if (result.turn_id === request) {
      const entry = listeningEntry(result);
      if (result.origin === "corpus")
        check(
          isDeepStrictEqual(listening[result.pcmu_sha256], entry),
          "stale_listening",
        );
      else check(!listening[result.pcmu_sha256], "unexpected_registration");
      result.trigger_review = {
        measured: entry,
        rule: LISTENING_RULE,
        consumers: evidence.uses.map((use) => use.roles[0].key),
        registered: result.origin === "corpus",
      };
    }
    records.push(record);
    audio.set(id, files);
    attempts.push(result);
  }
  const judge = (rows) =>
    buildReport({
      criteria: repairCriteria(),
      records: rows,
      utterances: manifest.utterances,
      readAudio: ({ attempt_id }) => audio.get(attempt_id),
    });
  const report = judge(records);
  // Use the official tie-breaker among *new* takes even when the original
  // scored better. Keep the sole unmodified control to cover all 13 turns.
  const comparison = judge(
    records.filter((r) => r.origin === "candidate" || r.turn_id === control),
  );
  const turns = report.turns.map((row) => {
    const best = comparison.turns.find(
      (r) => r.turn_id === row.turn_id,
    ).closest;
    return {
      turn_id: row.turn_id,
      case_id: row.case_id,
      input_sha256: row.input_sha256,
      criterion_sha256: row.criterion_sha256,
      status: row.status,
      registered_clip: row.registered_clip,
      closest_new_take: row.turn_id === control ? null : best.attempt_id,
      eligible_new_takes: row.adoptable.map((r) => r.attempt_id),
    };
  });
  return {
    source_commit: source,
    records_sha256: sha256(JSON.stringify(inputDigests)),
    evidence_kind: report.evidence_kind,
    counts_as_d2_or_d3: report.counts_as_d2_or_d3,
    formal_status: "not_run",
    authorizes_playback: false,
    summary: report.summary,
    turns,
    attempts,
    usage: evidence,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      plan: { type: "boolean" },
      usage: { type: "boolean" },
      records: { type: "string" },
      source: { type: "string" },
      overlay: { type: "string" },
      "overlay-source": { type: "string" },
      out: { type: "string" },
      "require-eligible": { type: "boolean" },
    },
  });
  if (values.plan) {
    await validateCorpus(manifest);
    console.log(JSON.stringify(measurementPlan()));
    return;
  }
  if (values.usage) {
    console.log(JSON.stringify(await usage(), null, 2));
    return;
  }
  check(
    values.records && /^[a-f0-9]{40}$/u.test(values.source) && values.out,
    "use --plan, --usage, or --records DIR --source SHA --out FILE [--require-eligible]",
  );
  const report = await reportFromDirectory(
    values.records,
    values.source,
    values.overlay,
    values["overlay-source"],
  );
  writeFileSync(values.out, JSON.stringify(report, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(JSON.stringify(report.summary));
  if (values["require-eligible"] && report.summary.gap) process.exitCode = 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await main();
