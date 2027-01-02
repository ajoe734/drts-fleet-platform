import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import {
  SYNTHETIC_AUDIO_CATALOG_VERSION,
  SYNTHETIC_AUDIO_LICENSE,
  SYNTHETIC_UTTERANCES,
} from "../../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import { preparedUtterance } from "../../../../tools/voice-d2-live-provider/prepared-case-caller.mjs";
import { readPreparedGrant } from "../../../../tools/voice-d2-live-provider/prepared-case-requirements.mjs";
import { synthesisInput } from "../../../fixtures/voice-audio-e2e/sources.mjs";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import {
  TRANSCODE_PROFILE,
  transcodeWavToPcmu,
} from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { loadCaseMap } from "../case-map/case-map.mjs";
import { eventTypes } from "./execution.mjs";

// Which caller audio starts each of the 16 cases that have events only, and the
// independent API timeout variant. Nothing here adds a turn to a case: its steps,
// probes and denominators stay those of the fixture. See audio-triggers.md.

export const TRIGGER_CATALOG_VERSION = "2026-12-27.triggers.v1";
export const TIMEOUT_VARIANT = "d2_api_timeout_fault_variant";
export const PACKET_BYTES = 160; // 20 ms of PCMU, 8 kHz, mono.

// The offline listening rule of execution.md. It is not relaxed here.
export const LISTENING_RULE = Object.freeze({
  recognisers: Object.freeze(["paraformer", "sense_voice"]),
  paddings: 11,
  required: 8,
});

// ---- Where the words come from ---------------------------------------------------

/** A recording of the reviewed corpus, borrowed from the case it belongs to. */
const corpus = (case_id, turn, purpose) => ({
  kind: "corpus",
  case_id,
  turn,
  purpose,
});
/** Words of synthetic-audio.mjs, recorded for this module. */
const authored = (case_id, turn, purpose) => ({
  kind: "authored",
  case_id,
  turn,
  purpose,
});
/** Words of a corpus case without a recording there, recorded for this module. */
const caseText = (case_id, turn, purpose) => ({
  kind: "case_text",
  case_id,
  turn,
  purpose,
});
/** Words that only an approved grant of the preparer can fill in. */
const granted = (turn, purpose) => ({ kind: "granted", turn, purpose });

// ---- What has to be observed before a clip may be played -------------------------

// `hear`: nothing (the session is ready), an assistant prompt that asked for this
// role, or the complete readback of a proposal that is open for an answer.
// `after`: observations of this call, in this order, since the turn named by
// `since` (the previous one by default).
const first = (role, source) => ({ role, source, hear: null, after: [] });
const onPrompt = (role, source, after = [], more) => ({
  role,
  source,
  hear: "prompt",
  after,
  ...more,
});
const onReadback = (role, source, after = [], more) => ({
  role,
  source,
  hear: "readback",
  after,
  ...more,
});

const bookThenConfirm = () => [
  first("request", corpus("VA-B01", "utt_b01_01", "建立一筆可確認的叫車提案")),
  onReadback(
    "confirm",
    corpus("VA-B01", "utt_b01_02", "確認剛聽完的同一筆叫車提案"),
    [],
    { effect: "create_booking" },
  ),
];
const askForAgent = () =>
  corpus("VA-H08", "utt_h08_01", "讓通話進入真人轉接流程");
const RECONNECTED = Object.freeze([
  "provider_disconnected",
  "session_reconnected",
  "snapshot_loaded",
]);
const single = (caseId, purpose) => ({
  turns: [first("main", authored(caseId, "main", purpose))],
});
const prepared = (after = []) => ({
  turns: [
    first("first", granted("text", "準備器核准後的第一句")),
    onPrompt("followUp", granted("follow_up", "準備器核准後的追問"), after),
  ],
});

const ROWS = {
  "VA-C07": prepared(),
  "VA-H06": {
    turns: [
      first("requestHandoff", askForAgent()),
      onPrompt(
        "withdrawHandoff",
        corpus("VA-H05", "utt_h05_01", "撤回排隊。原句另含改單，僅取撤回用途"),
        ["handoff_requested"],
      ),
    ],
  },
  "VA-H07": { turns: [first("requestHandoff", askForAgent())] },
  "VA-H09": {
    turns: [
      ...bookThenConfirm(),
      onPrompt("requestHandoff", askForAgent(), ["operation_accepted"]),
    ],
  },
  "VA-H11": {
    turns: [
      first("requestHandoff", askForAgent()),
      onPrompt(
        "requestCallback",
        caseText("VA-H10", "utt_h10_01", "以原來電號碼的回撥取代排隊"),
        ["handoff_requested"],
      ),
      onReadback(
        "confirmCallback",
        corpus("VA-C05", "utt_c05_01", "確認剛聽完的同一筆回撥提案"),
      ),
    ],
  },
  "VA-G08": prepared(["geo_candidates_expired"]),
  "VA-G11": prepared(),
  "VA-R01": {
    turns: [
      first(
        "toolRequest",
        authored("VA-A05", "main", "讓模型送出原案列出的兩個唯讀工具"),
      ),
    ],
  },
  "VA-R03": single("VA-R03", "同一句要求查單與查規則兩個工具"),
  "VA-R06": {
    detour: {
      role: "clarifyLocation",
      source: authored("VA-R06", "clarifyLocation", "回答地點澄清，不得當確認"),
    },
    turns: [
      first("requestFirst", authored("VA-R06", "requestFirst", "第一筆預約")),
      onReadback(
        "confirmFirst",
        authored("VA-R06", "confirmFirst", "確認第一筆提案"),
        [],
        { effect: "create_booking", detour: true },
      ),
      onPrompt(
        "requestSecond",
        authored("VA-R06", "requestSecond", "第一筆完成後的第二筆預約"),
        ["receipt_committed"],
      ),
      onReadback(
        "confirmSecondExpired",
        authored("VA-R06", "confirmSecondExpired", "對已到期的第二筆提案作答"),
        ["proposal_expiry_staged"],
        { effect: "create_booking", detour: true },
      ),
      onPrompt(
        "resumeAfterReconnect",
        authored("VA-R06", "resumeAfterReconnect", "重新連線後要求重建提案"),
        RECONNECTED,
        // The assistant may rebuild the proposal without being asked.
        { unlessReadback: true },
      ),
      onReadback(
        "confirmSecondRevalidated",
        authored("VA-R06", "confirmSecondRevalidated", "確認重建後的新提案"),
        RECONNECTED,
        { effect: "create_booking", since: "confirmSecondExpired" },
      ),
    ],
  },
  "VA-R09": { turns: bookThenConfirm(), ending: "hangup" },
  "VA-A01": single("VA-A01", "接通正式入口"),
  "VA-A02": single("VA-A02", "載入正式工具清單的一輪知識查詢"),
  "VA-A04": single("VA-A04", "由正式入口啟動的一輪知識查詢"),
  "VA-A05": single("VA-A05", "走過正式查詢路徑的一輪對話"),
  "VA-S05": {
    turns: [
      ...bookThenConfirm(),
      onPrompt(
        "newCommand",
        corpus("VA-B04", "utt_b04_01", "授權到期後才提出的新取消要求"),
        ["operation_accepted", "grant_expired"],
      ),
    ],
  },
  [TIMEOUT_VARIANT]: { turns: bookThenConfirm(), ending: "lost_reply" },
};

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) freeze(inner);
  }
  return value;
}

/** Every role of a row, with the key that a turn judge answers with. */
const rolesOf = (id, { turns, detour }) =>
  [...turns, ...(detour ? [detour] : [])].map((turn) => ({
    ...turn,
    key: `${id}/${turn.role}`,
  }));

export const TRIGGER_ROWS = freeze(
  Object.fromEntries(
    Object.entries(ROWS).map(([id, row]) => [
      id,
      { ending: null, detour: null, ...row, roles: rolesOf(id, row) },
    ]),
  ),
);

/**
 * The 16 cases and the variant, checked against the case map every time. A new
 * case without caller audio, or one that got a turn, must be decided here first.
 */
export function triggerRows(map = loadCaseMap()) {
  const wanted = map.cases
    .filter(
      ({ prerequisites }) =>
        prerequisites.d2?.audio_input.needs_scenario_audio_trigger,
    )
    .map(({ case_id }) => ({
      id: case_id,
      kind: "case",
      reference_case_id: case_id,
    }));
  for (const { d2_variants } of map.smoke)
    for (const { id, audio_input, reference_case_id } of d2_variants)
      if (audio_input.needs_scenario_audio_trigger)
        wanted.push({ id, kind: "variant", reference_case_id });
  const known = Object.keys(TRIGGER_ROWS);
  if (
    wanted.length !== known.length ||
    wanted.some(({ id }) => !Object.hasOwn(TRIGGER_ROWS, id))
  )
    throw new Error("trigger_catalog_out_of_date");
  return wanted;
}

// ---- Recordings --------------------------------------------------------------------

export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

/** The exact words a role stands for, or undefined if its source has none. */
export function triggerText({ kind, case_id: caseId, turn }) {
  if (kind === "corpus") return synthesisInput("cases_86", caseId, turn);
  if (kind === "case_text")
    // A stage direction in front of the sentence is not spoken.
    return synthesisInput("cases_86", caseId, turn)?.replace(
      /^（[^）]*）/u,
      "",
    );
  if (kind !== "authored") return undefined;
  const entry = SYNTHETIC_UTTERANCES[caseId];
  return entry?.turns ? entry.turns[turn] : turn === "main" && entry?.text;
}

/** Why the listening result of a clip does not qualify it, or null. */
function unheard(listening) {
  if (!listening) return "clip_not_measured";
  const { recognisers, paddings, required } = LISTENING_RULE;
  return listening.paddings === paddings &&
    recognisers.every(
      (name) =>
        Number.isSafeInteger(listening[name]) &&
        listening[name] >= required &&
        listening[name] <= paddings,
    )
    ? null
    : "clip_not_recognisable";
}

const FILE_NAME = /^[a-z0-9][a-z0-9-]*\.(wav|ulaw)$/u;

async function readClip(root, { location, sha256: expected }, extension) {
  if (!FILE_NAME.test(location) || !location.endsWith(`.${extension}`))
    throw new Error("clip_location_invalid");
  const url = new URL(location, root);
  let bytes;
  try {
    // A link could leave the reviewed directory.
    if (!(await lstat(url)).isFile()) throw new Error();
    bytes = await readFile(url);
  } catch {
    throw new Error("clip_missing");
  }
  if (sha256(bytes) !== expected) throw new Error("clip_hash_mismatch");
  return { bytes, url };
}

/** Checks one recording against its words, its files and the pinned transcode. */
async function checkClip(root, clip, text) {
  if (clip.licence !== SYNTHETIC_AUDIO_LICENSE)
    throw new Error("clip_licence_invalid");
  if (clip.transcode_profile !== TRANSCODE_PROFILE.version)
    throw new Error("clip_profile_invalid");
  if (!text || clip.text_sha256 !== sha256(text))
    throw new Error("clip_text_mismatch");
  const wav = await readClip(root, clip.wav, "wav");
  const pcmu = await readClip(root, clip.pcmu, "ulaw");
  let transcoded;
  try {
    transcoded = transcodeWavToPcmu(wav.bytes).bytes;
  } catch {
    throw new Error("clip_wav_invalid");
  }
  if (!pcmu.bytes.length || pcmu.bytes.length % PACKET_BYTES)
    throw new Error("clip_truncated");
  if (!transcoded.equals(pcmu.bytes))
    throw new Error("clip_transcode_mismatch");
  return {
    text_sha256: clip.text_sha256,
    wav_sha256: clip.wav.sha256,
    pcmu_sha256: clip.pcmu.sha256,
    packets: pcmu.bytes.length / PACKET_BYTES,
    listening: clip.listening,
    location: pcmu.url.href,
  };
}

const AUDIO_ROOT = new URL("./trigger-audio/", import.meta.url);
const CORPUS_ROOT = new URL(
  "../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const readJson = async (url) => JSON.parse(await readFile(url, "utf8"));
const issued = new WeakSet();

/** Whether prepare() of a loaded library made this plan. */
export const isTriggerPlan = (plan) => issued.has(plan);

/**
 * Validates the corpus and the recordings of this module, once per run.
 *
 * @param audioRoot,corpusRoot File URLs. Tests use altered copies.
 * @param candidateSha,grantCases,env Where the preparer reads its grant from,
 *   and the exact case set it was approved for, by default the one case. A grant
 *   is never taken from the caller of this function.
 * @param grantedClips Recordings made for the approved words of that grant:
 *   `{ root, clips }`, with clips as in trigger-audio/manifest.json.
 */
export async function loadTriggers({
  audioRoot = AUDIO_ROOT,
  corpusRoot = CORPUS_ROOT,
  candidateSha,
  grantCases,
  env = process.env,
  grantedClips,
} = {}) {
  const rows = triggerRows();
  const { fixture, cases } = loadCaseMap();
  const steps = new Map(
    (
      await readJson(new URL(`../../../../${fixture.path}`, import.meta.url))
    ).cases.map((row) => [row.case_id, row.reproducible_inputs.turns_or_steps]),
  );
  const manifest = await readJson(new URL("manifest.json", audioRoot));
  if (
    manifest.schema_version !== 1 ||
    manifest.catalog_version !== TRIGGER_CATALOG_VERSION ||
    manifest.source_version !== SYNTHETIC_AUDIO_CATALOG_VERSION ||
    !Array.isArray(manifest.clips)
  )
    throw new Error("trigger_manifest_invalid");
  const { playbackAssets } = await validateCorpus(
    await readJson(new URL("manifest.json", corpusRoot)),
    { assetRoot: corpusRoot },
  );

  // A recording belongs to one role. The same bytes for two roles would let a
  // confirmation for one proposal pass as the confirmation for another.
  const recorded = new Map();
  const used = new Set();
  async function register(root, clips, texts) {
    for (const clip of clips) {
      const key = `${clip.case_id}/${clip.turn}`;
      const text = texts.get(key);
      if (!text || recorded.has(key) || used.has(clip.pcmu?.sha256))
        throw new Error("trigger_manifest_invalid");
      if (clip.pcmu?.sha256) used.add(clip.pcmu.sha256);
      recorded.set(
        key,
        await checkClip(root, clip, text).catch(({ message }) => ({
          reason: message.startsWith("clip_") ? message : "clip_invalid",
        })),
      );
    }
  }
  const roles = Object.values(TRIGGER_ROWS).flatMap(({ roles }) => roles);
  await register(
    audioRoot,
    manifest.clips,
    new Map(
      roles
        .filter(({ source }) => ["authored", "case_text"].includes(source.kind))
        .map(({ source }) => [
          `${source.case_id}/${source.turn}`,
          triggerText(source),
        ]),
    ),
  );

  function corpusClip({ case_id: caseId, turn }) {
    const asset = playbackAssets.find(
      (item) =>
        item.case_id === caseId &&
        item.turn_id === turn &&
        item.partition === "dev_tuning" &&
        item.source_type === "synthetic_tts",
    );
    if (!asset) return { reason: "clip_missing" };
    const { original, transcoded } = asset;
    return {
      text_sha256: sha256(
        triggerText({ kind: "corpus", case_id: caseId, turn }),
      ),
      wav_sha256: original.sha256,
      pcmu_sha256: transcoded.sha256,
      listening: manifest.corpus_listening?.[transcoded.sha256],
      location: new URL(transcoded.location, corpusRoot).href,
    };
  }

  // Index only the approved turns, before the UA snapshots the playback table.
  // Loading a recording never substitutes for the preparer's live grant check.
  function approvedWords(caseId) {
    const approved = grantCases ?? [caseId];
    try {
      if (approved.includes(caseId))
        return preparedUtterance(
          caseId,
          readPreparedGrant(candidateSha, approved, env),
        );
    } catch {
      return undefined;
    }
  }

  const controlled = new Map();
  if (Array.isArray(grantedClips?.clips)) {
    for (const { transcoded } of playbackAssets) used.add(transcoded.sha256);
    const texts = new Map();
    for (const [id, row] of Object.entries(TRIGGER_ROWS)) {
      for (const { source } of row.roles) {
        if (source.kind !== "granted") continue;
        const key = `${id}/${source.turn}`;
        const text = approvedWords(id)?.[source.turn];
        if (!text) continue;
        texts.set(key, text);
        controlled.set(key, { id, turn: source.turn });
      }
    }
    await register(
      grantedClips.root,
      grantedClips.clips.filter((clip) =>
        texts.has(`${clip?.case_id}/${clip?.turn}`),
      ),
      texts,
    );
  }

  function grantedClip(caseId, { turn }) {
    const words = approvedWords(caseId)?.[turn];
    if (!words) return { reason: "authorization_required" };
    const clip = recorded.get(`${caseId}/${turn}`);
    if (!clip) return { reason: "clip_missing" };
    if (!clip.reason && clip.text_sha256 !== sha256(words))
      return { reason: "clip_text_mismatch" };
    return clip;
  }

  const clipOf = async (caseId, source) =>
    source.kind === "corpus"
      ? corpusClip(source)
      : source.kind === "granted"
        ? grantedClip(caseId, source)
        : (recorded.get(`${source.case_id}/${source.turn}`) ?? {
            reason: "clip_missing",
          });

  /**
   * The plan of one row. `missing` names each role that cannot be spoken. The
   * executor does not dial a plan that has any.
   *
   * @param transportOnly Only for an isolated run whose provider stand-in knows
   *   the clips by their bytes. It accepts recordings that a recogniser cannot
   *   understand, and the plan and its result keep saying so.
   */
  async function prepare(id, { transportOnly = false } = {}) {
    const row = rows.find((item) => item.id === id);
    if (!row) throw new Error("unknown_trigger_row");
    const { turns, detour, ending, roles } = TRIGGER_ROWS[id];
    const missing = [];
    const resolved = new Map();
    for (const { role, key, source } of roles) {
      const clip = await clipOf(id, source);
      const reason =
        clip.reason ?? (transportOnly ? null : unheard(clip.listening));
      if (reason) missing.push({ case_id: id, role, reason });
      const { text_sha256, wav_sha256, pcmu_sha256, packets, listening } = clip;
      resolved.set(role, {
        role,
        key,
        source,
        ...(!clip.reason && {
          text_sha256,
          wav_sha256,
          pcmu_sha256,
          packets,
          listening,
          recognisable: unheard(listening) === null,
        }),
        // The media format of the case plans, which the UA already takes.
        ...(!reason && {
          media: { transcoded_sha256: pcmu_sha256, overlays: [] },
        }),
      });
    }
    const { required_evidence_levels: levels } = cases.find(
      ({ case_id }) => case_id === row.reference_case_id,
    );
    const plan = freeze({
      case_id: id,
      kind: row.kind,
      reference_case_id: row.reference_case_id,
      // R04 itself stays D1. Only its variant is spoken.
      reference_evidence_levels: [...levels],
      catalog_version: TRIGGER_CATALOG_VERSION,
      transport_only: transportOnly,
      turns: turns.map((turn) => ({ ...turn, ...resolved.get(turn.role) })),
      detour: detour && resolved.get(detour.role),
      ending,
      // What the case itself asks for, and this module does not prove.
      probes: steps.get(row.reference_case_id).map((step) => ({
        event_ref: step.event_ref,
        modality: step.modality,
        executable: eventTypes.has(step.modality),
        status: "not_run",
      })),
      missing,
    });
    issued.add(plan);
    return plan;
  }

  const assets = freeze([
    ...playbackAssets.map((asset) => ({
      ...asset,
      transcoded: {
        ...asset.transcoded,
        location: new URL(asset.transcoded.location, corpusRoot).href,
      },
    })),
    ...[...recorded.entries()]
      .filter(([, { reason }]) => !reason)
      .map(([key, { pcmu_sha256, location }]) => ({
        case_id: key.split("/")[0],
        turn_id: key,
        transcoded: { sha256: pcmu_sha256, location },
      })),
  ]);
  return Object.freeze({
    rows,
    prepare,
    /** A grant can expire between loading the library and creating the UA. */
    get playbackAssets() {
      if (!controlled.size) return assets;
      return Object.freeze(
        assets.filter(({ turn_id }) => {
          const role = controlled.get(turn_id);
          return !role || !grantedClip(role.id, role).reason;
        }),
      );
    },
  });
}
