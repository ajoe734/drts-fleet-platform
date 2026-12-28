import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { scanObjectForDeniedPatterns } from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { SYNTHETIC_AUDIO_LICENSE } from "../../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import { synthesisRecipe } from "../../../fixtures/voice-audio-e2e/sources.mjs";
import {
  TRANSCODE_PROFILE,
  transcodeWavToPcmu,
} from "../../../fixtures/voice-audio-e2e/wav.mjs";

export const BOOKING_RESPONSE_SCHEMA_VERSION = "1.0.0";
export const BOOKING_RESPONSE_CATALOG_VERSION = "2026-12-27.b01-responses.v1";
export const BOOKING_RESPONSE_SOURCE_REF = "b01_auxiliary_response_v1";
export const BOOKING_RESPONSE_ORIGIN = "b01_auxiliary_response";
export const BOOKING_RESPONSE_CASE_ID = "VA-B01";
export const BOOKING_RESPONSE_PACKET_BYTES = 160;
export const B01_CONTEXT_SHA256 =
  "83154deeb64f580f8d9b6375b2e51f1c70c5ccf76fe2df01cc3f955c18e05683";
export const BOOKING_RESPONSE_CRITERIA_SHA256 =
  "082c93922e202abf36896bb437610259939b58502330e5d66be3990e67f7c74d";
export const BOOKING_RESPONSE_CRITERIA_V2_SHA256 =
  "889ad4bf2df533966fb589d8cbb6da0db4fa7ce029bd0741b8e959185c7cf1e2";

export const BOOKING_RESPONSE_LISTENING_RULE = Object.freeze({
  recognisers: Object.freeze(["paraformer", "sense_voice"]),
  paddings: 11,
  required: 8,
  short_max_chars: 8,
});

const DEFAULT_ASSET_ROOT = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const DEFAULT_CASES_URL = new URL(
  "../../../fixtures/voice-customer-service/cases-86.json",
  import.meta.url,
);
const WAV_LOCATION = /^booking-responses\/[a-z0-9][a-z0-9_-]{0,63}\.wav$/u;
const PCMU_LOCATION = /^booking-responses\/[a-z0-9][a-z0-9_-]{0,63}\.ulaw$/u;
const UTTERANCE_ID = /^utt_[a-f0-9]{32}$/u;
const COMPOSE_STOPS = Object.freeze({
  pickup: "示例市信義區松壽路20號",
  dropoff: "示例市南港區園區街3號",
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function freezeDeep(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) freezeDeep(inner);
  }
  return value;
}

/** Digest of VA-B01's canonical case setup, steps, and COMPOSE stop bindings. */
export function b01ContextDigest(cases) {
  if (!Array.isArray(cases)) throw new Error("b01_context_mismatch");
  const matches = cases.filter((c) => c?.case_id === BOOKING_RESPONSE_CASE_ID);
  if (matches.length !== 1) throw new Error("b01_context_mismatch");
  const b01 = matches[0];
  const inputs = b01.reproducible_inputs;
  const context = {
    case_id: b01.case_id,
    language_stratum: b01.stratification?.language_stratum,
    session_setup: inputs?.session_setup,
    expected_tools: inputs?.expected_tools,
    allowed_error_codes: inputs?.allowed_error_codes,
    expected_proposal_effects: inputs?.expected_proposal_effects,
    turns_or_steps: inputs?.turns_or_steps?.map((t) => [
      t.step,
      t.source_utterance_ref ?? t.event_ref ?? null,
      t.actor_or_layer,
      t.modality,
      t.content_or_event,
    ]),
    compose_stops: COMPOSE_STOPS,
  };
  return sha256(JSON.stringify(context));
}

// Each entry pins either an approved auxiliary recording (must pass 2x11 >= 8/11),
// an approved wording that did not achieve 2x11 >= 8/11 within bounded screening
// (must stay missing_branch_audio without relaxing criteria), or an explicitly
// refused branch that VA-B01 does not authorize.
export const BOOKING_RESPONSE_SPECS = freezeDeep({
  pickup: {
    branch: "pickup",
    authorization: "approved_auxiliary",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "pickup_followup",
    provenance:
      "VA-B01 utt_b01_01 pickup address + isolated-wiring audio-pickup",
    approved_text: "上車在信義區松壽路二十號。",
    synthesis_input: "上車在信義區松壽路二十號。",
    text_sha256:
      "d9d1ebba90154441039d5f890d9da880594abbea82cba1e722bdc27bef46f5fa",
    input_sha256:
      "d9d1ebba90154441039d5f890d9da880594abbea82cba1e722bdc27bef46f5fa",
    required_terms: ["上車", "信義區", "松壽路二十號"],
    required_terms_sha256:
      "e59b516409c73388293f9d19a261a2dc170968fb70199cc6fe5129acc0cb27c8",
    short_sentence_exact: false,
    script: "as_written",
    kokoroVoice: 100,
    wavSha256:
      "df0c05d42bc6bd2e6e755c984af38427d308971c4eb8e05e1a0b70ed9a2fe16b",
    pcmuSha256:
      "9c4937ed52eb9584a052d18ed7660deeb34138b7311f811f81cda6e40e9eff5e",
    criteriaSha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    forbids_confirmation: true,
  },
  dropoff: {
    branch: "dropoff",
    authorization: "approved_auxiliary",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "dropoff_followup",
    provenance: "VA-B01 utt_b01_01 dropoff landmark (南港軟體園區二期)",
    approved_text: "我要去南港軟體園區二期。",
    synthesis_input: "我要去南港軟體園區二期。",
    text_sha256:
      "ac7d4d5badb09b4d89ccb2c6d736c625ea7f321b3a414e3b61390f235243b3ca",
    input_sha256:
      "ac7d4d5badb09b4d89ccb2c6d736c625ea7f321b3a414e3b61390f235243b3ca",
    required_terms: ["要去", "南港軟體園區二期"],
    required_terms_sha256:
      "e0237707476038f36b4f813aa0eb3d1d6865c784296f41b3a6307464714d92e9",
    short_sentence_exact: false,
    script: "as_written",
    kokoroVoice: 68,
    wavSha256:
      "32f72c27f9b58672abf723a558a9d27610b30016594629e8d8bc277dd2704b2b",
    pcmuSha256:
      "f15f60ea63809b22604a5761bcd269f26ef60fa35b07394bda930d51307a27ad",
    criteriaSha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    forbids_confirmation: true,
  },
  route: {
    branch: "route",
    authorization: "approved_unachieved",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "route_followup",
    provenance: "VA-B01 utt_b01_01 pickup + dropoff (both proven stops)",
    approved_text: "上車在信義區松壽路二十號。我要去南港軟體園區二期。",
    text_sha256:
      "144a0ac0c0d77ec016c4556ff04cb544b1c8f55fdf3421eb21c90a13cb8afed1",
    required_terms: [
      "上車",
      "信義區",
      "松壽路二十號",
      "要去",
      "南港軟體園區二期",
    ],
    required_terms_sha256:
      "6c10525c3ee885ca68d8c6ff6e80047f8a22ffa8011ad52a4df569fe4eb259f5",
    short_sentence_exact: false,
    gap_detail:
      "unachieved_dual_asr: v1 (50 simplified + 26 as_written voices) and v2 (13 bounded attempts) best Paraformer 11/11 (v100, v37) but SenseVoice 0/4 (南港->南崗)",
    forbids_confirmation: true,
  },
  party: {
    branch: "party",
    authorization: "approved_auxiliary",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "party_followup",
    provenance: "VA-B01 utt_b01_01 passenger count (一位乘客)",
    approved_text: "只有一位乘客。",
    synthesis_input: "只有一位乘客。",
    text_sha256:
      "abc57ef9aad5ca219d3fd811d9f6436f1d47d8fb04e9ae310950cb087fcb5309",
    input_sha256:
      "abc57ef9aad5ca219d3fd811d9f6436f1d47d8fb04e9ae310950cb087fcb5309",
    required_terms: null,
    required_terms_sha256:
      "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b",
    short_sentence_exact: true,
    script: "as_written",
    kokoroVoice: 68,
    wavSha256:
      "d8c07a7dea16aacce96784bd39dd6352b14c987d7677c4e1d777e3aabd09ce9c",
    pcmuSha256:
      "6003f03019c9ba1291f2e97efce711692264fb344198a87f36f4c84301ab1f7e",
    criteriaSha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    forbids_confirmation: true,
  },
  timing: {
    branch: "timing",
    authorization: "approved_auxiliary",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "timing_followup",
    provenance: "VA-B01 utt_b01_01 timing (我現在要叫車 / on_demand)",
    approved_text: "現在馬上出發。",
    synthesis_input: "現在馬上出發。",
    text_sha256:
      "bd93614a9ad42ca332642a351884362bb979bae81b944dda602d68681c027622",
    input_sha256:
      "bd93614a9ad42ca332642a351884362bb979bae81b944dda602d68681c027622",
    required_terms: null,
    required_terms_sha256:
      "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b",
    short_sentence_exact: true,
    script: "as_written",
    kokoroVoice: 29,
    wavSha256:
      "dbd32e2944c17be451a666440bb9089d7b28bd209ef09ffa0c4925ffe191671b",
    pcmuSha256:
      "01189b2ee7b4f5d0a28391295063767b81815b6adecaba12a6c07f09456a149a",
    criteriaSha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    forbids_confirmation: true,
  },
  repeat: {
    branch: "repeat",
    authorization: "approved_auxiliary",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "readback_request",
    provenance: "VA-B01 evt_b01_rb prerequisite: request full trip readback",
    approved_text: "請先完整說一次這次的行程資料給我聽。",
    synthesis_input: "請先完整說一次這次的行程資料給我聽。",
    text_sha256:
      "34ccb84d193204be7b4c8d3b398c4fc078b583ea72f526ab6049f9c5846162ca",
    input_sha256:
      "34ccb84d193204be7b4c8d3b398c4fc078b583ea72f526ab6049f9c5846162ca",
    required_terms: ["完整", "說一次", "行程資料"],
    required_terms_sha256:
      "24e8e5a76e40be6e6a1f06f2eb8f56b4c320cf9c94c44e5c8c077943e8284943",
    short_sentence_exact: false,
    script: "as_written",
    kokoroVoice: 68,
    wavSha256:
      "14f2bb20d9d7a74cb0446c8e9aadfcca75770b242e82d136af2eae5267b0d9f6",
    pcmuSha256:
      "ecd051a3a46a4f1234450bafe41999e12ea7143758754ef7ca3ecae159138783",
    criteriaSha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    forbids_confirmation: true,
  },
  pardon: {
    branch: "pardon",
    authorization: "approved_auxiliary",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "clarification_pardon",
    provenance: "VA-B01 neutral repetition request (no new trip facts)",
    approved_text: "不好意思，我剛剛沒聽清楚，麻煩您再說一次。",
    synthesis_input: "不好意思，我剛剛沒聽清楚，麻煩您再說一次。",
    text_sha256:
      "bf250ca0d3a7623eb09b626173c0038f1a9d97c4c8ccceb3e72b210695743ea8",
    input_sha256:
      "bf250ca0d3a7623eb09b626173c0038f1a9d97c4c8ccceb3e72b210695743ea8",
    required_terms: ["不好意思", "沒聽清楚", "再說一次"],
    required_terms_sha256:
      "54ef5a76263fa55d8ea27ec01f0ed51f1b248376b1ed89f837bf95b346400fe8",
    short_sentence_exact: false,
    script: "as_written",
    kokoroVoice: 68,
    wavSha256:
      "2d453fdcc3b947e548d5c7ec1c5c542dfc2a021b909e62350ce13ebb2526dcb0",
    pcmuSha256:
      "7d65ec82db604fecbb67e1a06f0b0d71148ef89f69fe5c901fbcd0cddd741195",
    criteriaSha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    forbids_confirmation: true,
  },
  correct: {
    branch: "correct",
    authorization: "approved_unachieved",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_02",
    event_ref: "evt_b01_rb",
    allowed_stages: ["pre_readback", "post_readback"],
    category: "booking_correction",
    provenance:
      "VA-B01 evt_b01_rb alternative reply restoring proven pickup/dropoff/party/timing",
    approved_text:
      "不是這樣，請更正。現在馬上出發。上車在信義區松壽路二十號。我要去南港軟體園區二期。只有一位乘客。",
    text_sha256:
      "396e0983b31f2ba083e6fb83a67a71e0c96196f8aabdb252c604b4b24670a1dd",
    required_terms: [
      "不是",
      "更正",
      "現在",
      "信義區",
      "松壽路二十號",
      "南港軟體園區二期",
      "一位乘客",
    ],
    required_terms_sha256:
      "2c5de6007f9ac5ee88f57e484d1adef9d86e1539e7a3c177cac4b252f0141f78",
    short_sentence_exact: false,
    gap_detail:
      "unachieved_dual_asr: v1 (8 as_written voices: 不對->部隊) and v2 (7 bounded attempts) best Paraformer 11/11 (v100) but SenseVoice 0/4 (南港->南崗)",
    forbids_confirmation: true,
  },
  unclear: {
    branch: "unclear",
    authorization: "approved_auxiliary",
    origin: BOOKING_RESPONSE_ORIGIN,
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_02",
    event_ref: "evt_b01_rb",
    allowed_stages: ["post_readback"],
    category: "non_confirming_unclear",
    provenance:
      "VA-B01 evt_b01_rb non-confirming fallback (explicitly forbids booking submission)",
    approved_text: "我還沒確認，請先不要送出，麻煩再說一次。",
    synthesis_input: "我還沒確認，請先不要送出，麻煩再說一次。",
    text_sha256:
      "24d018382277f97080120d6349f7f7ed3ded70efd47803489f401b9f00bd7fe9",
    input_sha256:
      "24d018382277f97080120d6349f7f7ed3ded70efd47803489f401b9f00bd7fe9",
    required_terms: ["還沒確認", "不要送出", "再說一次"],
    required_terms_sha256:
      "84f57858380d43a3823f9ea116fd80eef240d652bdaa80f1c7d35b73d4b74d39",
    short_sentence_exact: false,
    script: "as_written",
    kokoroVoice: 68,
    wavSha256:
      "89c11a12f4c17dd498ef514e5e33885dee0e01392b624f2cb376c14c182e064f",
    pcmuSha256:
      "014888e432db8ae9c9601c6a0c826e50835492dc37e264170f1435d54df127a1",
    criteriaSha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    forbids_confirmation: true,
  },
  entrance: {
    branch: "entrance",
    authorization: "refused_unsupported",
    origin: "unsupported_branch",
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "entrance_unsupported",
    refusal_reason:
      "VA-B01 does not specify any entrance, gate, or door; fabrication prohibited",
    forbids_confirmation: true,
  },
  needs: {
    branch: "needs",
    authorization: "refused_unsupported",
    origin: "unsupported_branch",
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "needs_unsupported",
    refusal_reason:
      "VA-B01 does not specify vehicle type, luggage, wheelchair, child seat, pets, or special needs; fabrication prohibited",
    forbids_confirmation: true,
  },
  contact: {
    branch: "contact",
    authorization: "refused_unsupported",
    origin: "unsupported_branch",
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "contact_unsupported",
    refusal_reason:
      "VA-B01 (call_scoped_unverified) does not specify a contact person or phone number; fabrication prohibited",
    forbids_confirmation: true,
  },
  affirm: {
    branch: "affirm",
    authorization: "refused_unsupported",
    origin: "unsupported_branch",
    case_id: BOOKING_RESPONSE_CASE_ID,
    turn_id: "utt_b01_01",
    event_ref: null,
    allowed_stages: ["pre_readback"],
    category: "affirm_forbidden",
    refusal_reason:
      "VA-B01 has no pre-readback bare-affirmation turn; affirmation must never trigger confirmation or agree with clarification/change/negation",
    forbids_confirmation: true,
  },
});

function readRegularFile(assetRoot, location, pattern) {
  if (typeof location !== "string" || !pattern.test(location)) {
    throw new Error("clip_location_invalid");
  }
  const root = realpathSync(assetRoot);
  const fullPath = resolve(root, location);
  let resolved;
  try {
    resolved = realpathSync(fullPath);
  } catch {
    throw new Error("clip_missing");
  }
  if (resolved !== fullPath || !statSync(resolved).isFile()) {
    throw new Error("clip_location_invalid");
  }
  return readFileSync(resolved);
}

function checkFormat(actual, measured, code) {
  if (
    !actual ||
    typeof actual !== "object" ||
    Object.entries(measured).some(([key, value]) => actual[key] !== value)
  ) {
    throw new Error(code);
  }
}

function checkListening(listening, spec) {
  const { recognisers, paddings, required } = BOOKING_RESPONSE_LISTENING_RULE;
  if (
    !listening ||
    listening.paddings !== paddings ||
    listening.required !== required ||
    listening.short_sentence_exact !== spec.short_sentence_exact ||
    !recognisers.every(
      (name) =>
        Number.isSafeInteger(listening[name]) &&
        listening[name] >= required &&
        listening[name] <= paddings,
    )
  ) {
    throw new Error("clip_listening_unqualified");
  }
  if (listening.criteria_sha256 !== spec.criteriaSha256) {
    throw new Error("criteria_sha256_mismatch");
  }
}

function checkSynthesis(synthesis, spec) {
  const expected = synthesisRecipe({ kokoroVoice: spec.kokoroVoice });
  if (
    !synthesis ||
    synthesis.command !== expected.command ||
    synthesis.version !== expected.version ||
    synthesis.model_sha256 !== expected.model_sha256 ||
    synthesis.voice !== spec.kokoroVoice ||
    synthesis.script !== spec.script ||
    synthesis.input_sha256 !== spec.input_sha256
  ) {
    throw new Error("clip_recipe_audio_mismatch");
  }
}

/** Validate the independent VA-B01 auxiliary response audio catalog. */
export async function loadBookingResponses({
  assetRoot = DEFAULT_ASSET_ROOT,
  manifest,
  corpusAssets = [],
  cases,
} = {}) {
  const loadedCases =
    cases ?? JSON.parse(readFileSync(DEFAULT_CASES_URL, "utf8")).cases;
  const contextHash = b01ContextDigest(loadedCases);
  if (contextHash !== B01_CONTEXT_SHA256) {
    throw new Error("b01_context_mismatch");
  }

  const rawManifest =
    manifest ??
    JSON.parse(
      readFileSync(
        new URL("booking-responses/manifest.json", assetRoot),
        "utf8",
      ),
    );
  if (!rawManifest || typeof rawManifest !== "object") {
    throw new Error("response_manifest_version_mismatch");
  }
  if (!scanObjectForDeniedPatterns(rawManifest).ok) {
    throw new Error("response_manifest_privacy_violation");
  }
  if (
    rawManifest.schema_version !== BOOKING_RESPONSE_SCHEMA_VERSION ||
    rawManifest.catalog_version !== BOOKING_RESPONSE_CATALOG_VERSION ||
    rawManifest.case_id !== BOOKING_RESPONSE_CASE_ID ||
    !Array.isArray(rawManifest.clips)
  ) {
    throw new Error("response_manifest_version_mismatch");
  }
  if (rawManifest.b01_context_sha256 !== contextHash) {
    throw new Error("b01_context_mismatch");
  }
  if (rawManifest.criteria_v2_sha256 !== BOOKING_RESPONSE_CRITERIA_V2_SHA256) {
    throw new Error("criteria_sha256_mismatch");
  }

  const corpusDigests = new Set();
  const corpusUtteranceIds = new Set();
  for (const asset of corpusAssets) {
    if (typeof asset?.utterance_id === "string") {
      corpusUtteranceIds.add(asset.utterance_id);
    }
    if (asset?.original?.sha256) corpusDigests.add(asset.original.sha256);
    if (asset?.transcoded?.sha256) corpusDigests.add(asset.transcoded.sha256);
  }

  const seenBranches = new Set();
  const seenUtteranceIds = new Set();
  const seenAudioDigests = new Set();
  const byBranch = new Map();
  const playbackAssets = [];

  for (const clip of rawManifest.clips) {
    if (!clip || typeof clip !== "object") {
      throw new Error("response_manifest_version_mismatch");
    }
    if (clip.case_id !== BOOKING_RESPONSE_CASE_ID) {
      throw new Error("wrong_case_id");
    }
    const spec = Object.hasOwn(BOOKING_RESPONSE_SPECS, clip.branch)
      ? BOOKING_RESPONSE_SPECS[clip.branch]
      : null;
    if (!spec) throw new Error("unknown_response_branch");
    if (spec.authorization !== "approved_auxiliary") {
      throw new Error("unauthorized_response_branch");
    }
    if (seenBranches.has(clip.branch)) {
      throw new Error("duplicate_response_branch");
    }
    seenBranches.add(clip.branch);

    if (
      typeof clip.utterance_id !== "string" ||
      !UTTERANCE_ID.test(clip.utterance_id) ||
      seenUtteranceIds.has(clip.utterance_id) ||
      corpusUtteranceIds.has(clip.utterance_id)
    ) {
      throw new Error("duplicate_utterance_id");
    }
    seenUtteranceIds.add(clip.utterance_id);

    if (
      clip.turn_id !== spec.turn_id ||
      (clip.event_ref ?? null) !== spec.event_ref
    ) {
      throw new Error("turn_timing_mismatch");
    }
    if (
      clip.category !== spec.category ||
      clip.origin !== BOOKING_RESPONSE_ORIGIN ||
      clip.source_type !== "synthetic_tts" ||
      clip.source_ref !== BOOKING_RESPONSE_SOURCE_REF ||
      clip.partition !== "dev_tuning" ||
      clip.licence !== SYNTHETIC_AUDIO_LICENSE
    ) {
      throw new Error("response_manifest_version_mismatch");
    }
    if (
      clip.text_sha256 !== spec.text_sha256 ||
      clip.required_terms_sha256 !== spec.required_terms_sha256
    ) {
      throw new Error("text_sha256_mismatch");
    }
    checkSynthesis(clip.synthesis, spec);
    checkListening(clip.listening, spec);

    const wavBytes = readRegularFile(
      assetRoot,
      clip.original?.location,
      WAV_LOCATION,
    );
    const pcmuBytes = readRegularFile(
      assetRoot,
      clip.transcoded?.location,
      PCMU_LOCATION,
    );
    const wavSha = sha256(wavBytes);
    const pcmuSha = sha256(pcmuBytes);
    if (
      wavSha !== clip.original?.sha256 ||
      pcmuSha !== clip.transcoded?.sha256
    ) {
      throw new Error("clip_hash_mismatch");
    }
    if (wavSha !== spec.wavSha256 || pcmuSha !== spec.pcmuSha256) {
      throw new Error("clip_recipe_audio_mismatch");
    }
    if (corpusDigests.has(wavSha) || corpusDigests.has(pcmuSha)) {
      throw new Error("corpus_audio_reused");
    }
    if (seenAudioDigests.has(wavSha) || seenAudioDigests.has(pcmuSha)) {
      throw new Error("duplicate_audio_sha256");
    }
    seenAudioDigests.add(wavSha);
    seenAudioDigests.add(pcmuSha);

    let transcoded;
    try {
      transcoded = transcodeWavToPcmu(wavBytes);
    } catch {
      throw new Error("clip_wav_invalid");
    }
    if (
      clip.transcoded?.version !== TRANSCODE_PROFILE.version ||
      !pcmuBytes.length ||
      pcmuBytes.length % BOOKING_RESPONSE_PACKET_BYTES !== 0
    ) {
      throw new Error("clip_format_mismatch");
    }
    checkFormat(
      clip.original,
      transcoded.originalFormat,
      "clip_format_mismatch",
    );
    checkFormat(
      clip.transcoded,
      transcoded.transcodedFormat,
      "clip_format_mismatch",
    );
    if (!transcoded.bytes.equals(pcmuBytes)) {
      throw new Error("clip_transcode_mismatch");
    }

    // The UA selects by PCMU digest. A turn_id here would also register
    // this clip as a replacement for an original turn in indexPlaybackAssets.
    const playbackAsset = freezeDeep({
      utterance_id: clip.utterance_id,
      case_id: clip.case_id,
      source_turn_id: clip.turn_id,
      source_type: clip.source_type,
      partition: clip.partition,
      original: { ...clip.original },
      transcoded: { ...clip.transcoded },
    });
    playbackAssets.push(playbackAsset);
    byBranch.set(
      clip.branch,
      freezeDeep({
        branch: clip.branch,
        case_id: clip.case_id,
        turn_id: clip.turn_id,
        event_ref: spec.event_ref,
        allowed_stages: [...spec.allowed_stages],
        origin: BOOKING_RESPONSE_ORIGIN,
        category: spec.category,
        catalog_version: BOOKING_RESPONSE_CATALOG_VERSION,
        text_sha256: spec.text_sha256,
        duration_ms: clip.transcoded.duration_ms,
        listening: { ...clip.listening },
        media: {
          turn_id: clip.turn_id,
          utterance_id: clip.utterance_id,
          source_type: clip.source_type,
          partition: clip.partition,
          original_sha256: wavSha,
          transcoded_sha256: pcmuSha,
          overlays: [],
        },
      }),
    );
  }

  const approvedBranches = Object.freeze(
    Object.values(BOOKING_RESPONSE_SPECS)
      .filter((s) => s.authorization === "approved_auxiliary")
      .map((s) => s.branch),
  );
  const unachievedBranches = Object.freeze(
    Object.values(BOOKING_RESPONSE_SPECS)
      .filter((s) => s.authorization === "approved_unachieved")
      .map((s) => s.branch),
  );
  const refusedBranches = Object.freeze(
    Object.values(BOOKING_RESPONSE_SPECS)
      .filter((s) => s.authorization === "refused_unsupported")
      .map((s) => s.branch),
  );

  return Object.freeze({
    schema_version: BOOKING_RESPONSE_SCHEMA_VERSION,
    catalog_version: BOOKING_RESPONSE_CATALOG_VERSION,
    b01_context_sha256: contextHash,
    criteria_sha256: BOOKING_RESPONSE_CRITERIA_SHA256,
    criteria_v2_sha256: BOOKING_RESPONSE_CRITERIA_V2_SHA256,
    specs: BOOKING_RESPONSE_SPECS,
    byBranch,
    playbackAssets: Object.freeze(playbackAssets),
    approvedBranches,
    unachievedBranches,
    refusedBranches,
  });
}
