import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { scanObjectForDeniedPatterns } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  audioTurns,
  calibrationSeeds,
  callerSegments,
  environmentLines,
  proceduralNoiseWav,
  readsNumbers,
  synthesisInput,
  synthesisRecipe,
  ttsSeeds,
} from "./sources.mjs";
import { transcodeWavToPcmu } from "./wav.mjs";

const here = new URL(".", import.meta.url);
const readFixture = (name) =>
  JSON.parse(readFileSync(new URL(name, here), "utf8"));
const schema = readFixture("manifest.schema.json");
const bookingResponses = readFixture("booking-responses/manifest.json");
const { mandatory_language_strata: strata } = readFixture(
  "../voice-customer-service/stratified-corpus-plan.json",
);
const humanLicense = "voice_e2e_internal_evaluation";
const identityKeys = ["speaker_id", "script_family_id", "recording_session_id"];
const isolationKeys = [...identityKeys, "original_sha256", "transcoded_sha256"];

export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

// A human-only manifest can still contain a seed or auxiliary synthetic clip,
// even in a different WAV wrapper.
const noiseWav = proceduralNoiseWav();
const seedDigests = [
  ...[...ttsSeeds, ...calibrationSeeds].flatMap((seed) => [
    seed.wavSha256,
    seed.pcmuSha256,
  ]),
  ...bookingResponses.clips.flatMap((clip) => [
    clip.original.sha256,
    clip.transcoded.sha256,
  ]),
  sha256(noiseWav),
  sha256(transcodeWavToPcmu(noiseWav).bytes),
];

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Match the keywords used by the checked-in schema. This helper is private to
// this module, so the offline entrypoint needs only Node and the repo fixtures.
function schemaIssue(rule, value, path = "manifest") {
  if (rule.$ref)
    return schemaIssue(schema.$defs[rule.$ref.split("/").at(-1)], value, path);
  if (
    rule.oneOf &&
    rule.oneOf.filter((option) => !schemaIssue(option, value, path)).length !==
      1
  ) {
    return path;
  }
  if (rule.const !== undefined && value !== rule.const) return path;
  if (rule.enum && !rule.enum.includes(value)) return path;

  if (rule.type === "object" || rule.properties) {
    if (!object(value)) return path;
    for (const key of rule.required ?? []) {
      if (!Object.hasOwn(value, key)) return `${path}.${key}`;
    }
    for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(rule.properties, key)) {
        if (rule.additionalProperties === false) return path;
        continue;
      }
      const issue = schemaIssue(rule.properties[key], field, `${path}.${key}`);
      if (issue) return issue;
    }
    return null;
  }

  switch (rule.type) {
    case "array": {
      if (!Array.isArray(value) || value.length < rule.minItems) return path;
      if (rule.uniqueItems && new Set(value).size !== value.length) return path;
      for (const [index, item] of value.entries()) {
        const issue = schemaIssue(rule.items, item, `${path}[${index}]`);
        if (issue) return issue;
      }
      break;
    }
    case "string":
      if (
        typeof value !== "string" ||
        value.length < rule.minLength ||
        value.length > rule.maxLength
      )
        return path;
      if (
        rule.pattern &&
        new RegExp(rule.pattern, "u").exec(value)?.[0] !== value
      )
        return path;
      break;
    case "integer":
      if (
        !Number.isSafeInteger(value) ||
        value < rule.minimum ||
        value > rule.maximum
      )
        return path;
      break;
    case "null":
      if (value !== null) return path;
      break;
  }
  return null;
}

function check(condition, code) {
  if (!condition) throw new Error(code);
}

function checkReference(asset, extension, bucket) {
  const { location, sha256: digest } = asset;
  check(location.startsWith("gs://"), "human_audio_requires_controlled_uri");
  const uri = new URL(location);
  check(uri.hostname === bucket, "unapproved_controlled_bucket");
  check(
    uri.pathname === `/voice-audio-e2e/${digest}.${extension}`,
    "controlled_uri_hash_or_format_mismatch",
  );
}

// A turn with two lines needs both labels, and they must belong together. This
// holds for human recordings too, so none of them can stand for the whole turn,
// and none of a sound beside the caller can pass as something the caller said.
function checkSegment({ turn_id, segment }) {
  const rows = [...callerSegments, ...environmentLines].filter(
    ({ turnId }) => turnId === turn_id,
  );
  check(rows.length === 0 || segment, "segment_required");
  check(
    !segment ||
      rows.some(
        ({ scenario, role }) =>
          scenario === segment.scenario && role === segment.role,
      ),
    "segment_unknown_for_turn",
  );
}

function checkSource(entry, controlledStore) {
  const { source_type, source_ref, synthesis, original, transcoded } = entry;
  if (source_type === "human_consented") {
    check(
      original.location.startsWith("gs://") &&
        transcoded.location.startsWith("gs://"),
      "human_audio_requires_controlled_uri",
    );
    check(
      controlledStore?.bucket &&
        typeof controlledStore.read === "function" &&
        typeof controlledStore.isConsentCurrent === "function",
      "human_controlled_store_and_consent_required",
    );
    checkReference(original, "wav", controlledStore.bucket);
    checkReference(transcoded, "ulaw", controlledStore.bucket);
    checkReference(
      entry.rights.consent_evidence,
      "json",
      controlledStore.bucket,
    );
  } else {
    check(
      original.location.startsWith("seeds/") &&
        original.location.endsWith(".wav") &&
        transcoded.location.startsWith("seeds/") &&
        transcoded.location.endsWith(".ulaw"),
      "synthetic_seed_paths_required",
    );
    const input = synthesisInput(
      source_ref,
      entry.case_id,
      entry.turn_id,
      entry.segment?.role,
    );
    check(
      input && sha256(input) === synthesis.input_sha256,
      "synthesis_input_sha256_mismatch",
    );
  }

  // Every approved TTS recipe is clean, single-voice Mandarin.
  // A different script label or partition cannot change the rendered audio.
  if (source_type === "synthetic_tts") {
    check(
      entry.language_stratum === "cmn_tw_mandarin" &&
        entry.accent === "synthetic_mandarin_unspecified" &&
        entry.speech_rate === "normal" &&
        entry.noise_profile === "quiet_indoor",
      "tts_recipe_stratum_mismatch",
    );
  } else if (source_type === "noise_overlay") {
    check(
      entry.language_stratum === "not_applicable" &&
        entry.accent === "not_applicable" &&
        entry.speech_rate === "not_applicable" &&
        entry.noise_profile === "synthetic_white_noise" &&
        entry.scoring_only.semantic_tags.length === 0,
      "noise_overlay_is_not_speech",
    );
  } else {
    check(
      entry.language_stratum !== "not_applicable" &&
        entry.accent !== "not_applicable" &&
        entry.speech_rate !== "not_applicable" &&
        entry.noise_profile !== "synthetic_white_noise",
      "speech_stratification_required",
    );
    check(
      entry.accent !== "synthetic_mandarin_unspecified",
      "human_accent_required",
    );
  }
}

function binding(entry) {
  return {
    utterance_id: entry.utterance_id,
    language_stratum: entry.language_stratum,
    speaker_id: entry.speaker_id,
    script_family_id: entry.script_family_id,
    recording_session_id: entry.recording_session_id,
    partition: entry.partition,
    case_id: entry.case_id,
    turn_id: entry.turn_id,
    // Consent claims are flat, so the two labels are separate claims.
    ...(entry.segment && {
      segment_scenario: entry.segment.scenario,
      segment_role: entry.segment.role,
    }),
    original_sha256: entry.original.sha256,
    transcoded_sha256: entry.transcoded.sha256,
  };
}

async function readChecked(asset, read) {
  let bytes;
  try {
    bytes = await read(asset.location);
  } catch {
    throw new Error("asset_unavailable");
  }
  check(Buffer.isBuffer(bytes) && bytes.length > 0, "empty_asset");
  check(sha256(bytes) === asset.sha256, "asset_sha256_mismatch");
  return bytes;
}

async function checkConsent(entry, store) {
  const evidence = entry.rights.consent_evidence;
  const bytes = await readChecked(evidence, (location) => store.read(location));
  let proof;
  try {
    proof = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("invalid_consent_evidence");
  }
  const expected = {
    ...binding(entry),
    status: "granted",
    license: humanLicense,
    scope: "voice_audio_e2e",
  };
  check(
    object(proof) &&
      Object.keys(proof).length === Object.keys(expected).length &&
      Object.entries(expected).every(([key, value]) => proof[key] === value),
    "consent_claims_mismatch",
  );
  let current;
  try {
    current = await store.isConsentCurrent(
      { ...evidence },
      Object.freeze(expected),
    );
  } catch {
    throw new Error("consent_registry_unavailable");
  }
  check(current === true, "human_consent_not_current");
}

function localReader(assetRoot) {
  return (location) => {
    const root = realpathSync(assetRoot);
    const path = resolve(root, location);
    check(
      realpathSync(path) === path && statSync(path).isFile(),
      "invalid_local_asset",
    );
    return readFileSync(path);
  };
}

function checkFormat(asset, measured, code) {
  check(
    Object.entries(measured).every(([key, value]) => asset[key] === value),
    code,
  );
}

function playbackAsset(entry) {
  return {
    utterance_id: entry.utterance_id,
    case_id: entry.case_id,
    turn_id: entry.turn_id,
    // For the compiler only. It never reaches the caller side.
    ...(entry.segment && { segment: { ...entry.segment } }),
    source_type: entry.source_type,
    partition: entry.partition,
    original: { ...entry.original },
    transcoded: { ...entry.transcoded },
  };
}

// Classify only after checking the audio, consent and partition isolation.
function reportSources(utterances) {
  const sourceCounts = { synthetic: 0, human_tuning: 0, human_holdout: 0 };
  const holdout = [];
  for (const entry of utterances) {
    if (entry.source_type === "noise_overlay") continue;
    if (entry.source_type === "synthetic_tts") sourceCounts.synthetic++;
    else if (entry.source_type === "human_consented") {
      if (entry.partition === "final_holdout") holdout.push(entry);
      else sourceCounts.human_tuning++;
    }
  }
  sourceCounts.human_holdout = holdout.length;
  return { sourceCounts, humanHoldout: reportHumanHoldout(holdout) };
}

function reportHumanHoldout(holdout) {
  const results = strata.map(
    ({
      stratum_id,
      min_holdout_samples_required,
      min_distinct_speakers_required,
    }) => {
      const entries = holdout.filter(
        ({ language_stratum }) => language_stratum === stratum_id,
      );
      const speakers = new Set(entries.map(({ speaker_id }) => speaker_id))
        .size;
      let status = "meets_sample_and_speaker_minima";
      if (entries.length === 0) status = "insufficient_not_acquired";
      else if (
        entries.length < min_holdout_samples_required ||
        speakers < min_distinct_speakers_required
      )
        status = "insufficient";
      return {
        stratum_id,
        min_samples: min_holdout_samples_required,
        min_distinct_speakers: min_distinct_speakers_required,
        human_samples: entries.length,
        distinct_speakers: speakers,
        sufficiency_status: status,
      };
    },
  );
  return {
    min_samples: results.reduce((sum, result) => sum + result.min_samples, 0),
    human_samples: holdout.length,
    all_strata_meet_minima: results.every(
      ({ sufficiency_status }) =>
        sufficiency_status === "meets_sample_and_speaker_minima",
    ),
    strata: results,
  };
}

/** Validate the complete manifest before releasing any playback descriptors. */
export async function validateCorpus(
  manifest,
  {
    assetRoot = fileURLToPath(here),
    controlledStore,
    requireHumanHoldout = false,
  } = {},
) {
  const issue = schemaIssue(schema, manifest);
  check(!issue, `manifest_schema_invalid: ${issue}`);
  check(scanObjectForDeniedPatterns(manifest).ok, "manifest_privacy_violation");

  // Storage adapters are asynchronous. Keep the validated metadata stable while
  // waiting for their reads and consent decisions.
  const { utterances } = structuredClone(manifest);
  const ids = new Set();
  const humanDigests = new Map();
  const syntheticDigests = new Set(seedDigests);
  const seenPartitions = Object.fromEntries(
    isolationKeys.map((key) => [key, new Map()]),
  );
  for (const [index, entry] of utterances.entries()) {
    try {
      check(!ids.has(entry.utterance_id), "duplicate_utterance_id");
      ids.add(entry.utterance_id);
      const turns = audioTurns.get(entry.case_id);
      check(turns, "unknown_case");
      check(turns.has(entry.turn_id), "unknown_audio_turn");
      checkSegment(entry);
      checkSource(entry, controlledStore);
      const keys = binding(entry);
      for (const key of isolationKeys) {
        const value = keys[key];
        const seen = seenPartitions[key];
        check(
          !seen.has(value) || seen.get(value) === entry.partition,
          `partition_overlap:${key}`,
        );
        seen.set(value, entry.partition);
      }
      if (entry.source_type === "human_consented") {
        for (const key of ["original_sha256", "transcoded_sha256"]) {
          check(!humanDigests.has(keys[key]), "duplicate_human_audio");
          humanDigests.set(keys[key], { index, key });
        }
      } else {
        syntheticDigests.add(keys.original_sha256);
        syntheticDigests.add(keys.transcoded_sha256);
      }
    } catch (error) {
      throw new Error(`utterances[${index}]: ${error.message}`);
    }
  }

  // Compare after collecting both sources so manifest order cannot hide a conflict.
  for (const [digest, { index, key }] of humanDigests) {
    check(
      !syntheticDigests.has(digest),
      `utterances[${index}]: human_audio_matches_synthetic:${key}`,
    );
  }

  const readLocal = localReader(assetRoot);
  const usedSeeds = new Set();
  for (const [index, entry] of utterances.entries()) {
    try {
      const human = entry.source_type === "human_consented";
      if (human) await checkConsent(entry, controlledStore);
      const read = human
        ? (location) => controlledStore.read(location)
        : readLocal;
      const original = await readChecked(entry.original, read);
      const target = await readChecked(entry.transcoded, read);
      const { bytes, originalFormat, transcodedFormat } =
        transcodeWavToPcmu(original);
      checkFormat(entry.original, originalFormat, "original_format_mismatch");
      checkFormat(
        entry.transcoded,
        transcodedFormat,
        "transcoded_format_mismatch",
      );
      check(bytes.equals(target), "transcode_bytes_mismatch");
      if (entry.source_type === "synthetic_tts") {
        // The verified script, recipe, WAV and PCMU must match one approved seed.
        const approved = ttsSeeds.find(
          (seed) =>
            seed.caseId === entry.case_id &&
            seed.turnId === entry.turn_id &&
            seed.source === entry.source_ref &&
            isDeepStrictEqual(entry.synthesis, {
              ...synthesisRecipe(seed),
              input_sha256: seed.inputSha256,
            }) &&
            seed.wavSha256 === entry.original.sha256 &&
            seed.pcmuSha256 === entry.transcoded.sha256,
        );
        check(approved, "tts_recipe_audio_mismatch");
        // A second row under another ID would count one recording twice.
        check(!usedSeeds.has(approved), "duplicate_synthetic_audio");
        usedSeeds.add(approved);
        const { source_ref, case_id, turn_id, segment, synthesis } = entry;
        check(
          readsNumbers(
            synthesisInput(source_ref, case_id, turn_id, segment?.role),
            synthesis.command,
          ),
          "tts_script_numbers_skipped",
        );
        // The recipe above fixes which extra lexicon this turn was made with.
        for (const [location, digest] of Object.entries(
          synthesis.lexicon_files ?? {},
        ))
          await readChecked({ location, sha256: digest }, readLocal);
      } else if (entry.source_type === "noise_overlay") {
        check(original.equals(noiseWav), "noise_recipe_audio_mismatch");
      }
    } catch (error) {
      throw new Error(`utterances[${index}]: ${error.message}`);
    }
  }

  const { sourceCounts, humanHoldout } = reportSources(utterances);
  check(
    !requireHumanHoldout || humanHoldout.all_strata_meet_minima,
    "human_holdout_minima_unmet",
  );
  return {
    playbackAssets: utterances.map(playbackAsset),
    sourceCounts,
    humanHoldout,
  };
}

async function main(args) {
  const paths = args.filter((arg) => arg !== "--require-human-holdout");
  if (paths.length > 1 || paths.some((path) => path.startsWith("-"))) {
    throw new Error(
      "usage: validate.mjs [manifest.json] [--require-human-holdout]",
    );
  }
  const input = paths[0]
    ? resolve(paths[0])
    : fileURLToPath(new URL("manifest.json", here));
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(input, "utf8"));
  } catch {
    throw new Error("manifest_unreadable_or_invalid_json");
  }
  const { playbackAssets, sourceCounts, humanHoldout } = await validateCorpus(
    manifest,
    {
      assetRoot: dirname(input),
      requireHumanHoldout: args.includes("--require-human-holdout"),
    },
  );
  console.log(
    JSON.stringify(
      {
        validated_utterances: playbackAssets.length,
        source_counts: sourceCounts,
        human_holdout: humanHoldout,
      },
      null,
      2,
    ),
  );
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
