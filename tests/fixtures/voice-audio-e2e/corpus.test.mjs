import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  calibrationSeeds,
  callerLines,
  callerScript,
  callerSegments,
  environmentLines,
  numberRulesArg,
  synthesisInput,
  synthesisRecipe,
  ttsSeeds,
} from "./sources.mjs";
import { sha256, validateCorpus } from "./validate.mjs";
import { inspectWav, transcodeWavToPcmu } from "./wav.mjs";

const here = new URL(".", import.meta.url);
const checkedIn = () =>
  JSON.parse(readFileSync(new URL("manifest.json", here), "utf8"));
const bucket = "voice-corpus-unit-test";
const license = "voice_e2e_internal_evaluation";
// Read aloud as English letters. No recogniser understands them, so they prove
// format and playback only. Replacing one moves it to `kokoroTurns`.
const espeakTurns = [
  "utt_l01_01",
  "utt_b01_01",
  "utt_b02_01",
  "utt_b03_01",
  "utt_g01_02",
  "utt_g04_01",
  "utt_g05_01",
  "utt_l01_02",
  "utt_c02_01",
  "utt_c03_01",
  "utt_c03_02",
];
// Spoken line only, cut out of a script with a stage cue by `callerLines`.
const lineTurns = [
  "utt_h01_01",
  "utt_h04_02",
  "utt_m02_03",
  "utt_b05_03",
  "utt_c06_02",
  "utt_c11_01",
  "utt_c11_02",
  "utt_c10_03",
  "utt_g09_02",
  "utt_b06_02",
];
// Turns with two lines, and so with two recordings. `callerSegments` cut them,
// and `environmentLines` the last one, where nobody answers the assistant.
const splitTurns = ["utt_b05_01", "utt_b05_02", "utt_g03_01", "utt_c06_01"];
const splitRows = [...callerSegments, ...environmentLines];
// Seven recordings that earlier work made and measured, registered in one batch.
const batchTurns = [
  "utt_l03_02",
  "utt_b08_01",
  "utt_b10_01",
  "utt_b11_02",
  "utt_s04_01",
  "utt_g02_02",
  "utt_h02_01",
];
// Kokoro recordings that both offline recognisers heard at most silence offsets,
// except utt_c12_01: they write its 訂 as 定, so it proves no understanding.
const kokoroTurns = [
  "utt_r05_01",
  "utt_b01_02",
  "utt_b02_02",
  "utt_b03_02",
  "utt_b04_01",
  "utt_b04_02",
  "utt_c04_01",
  "utt_g01_01",
  "utt_g05_02",
  "utt_l01_03",
  "utt_c02_02",
  "utt_c05_01",
  "utt_h05_01",
  "utt_h08_01",
  "utt_l02_02",
  "utt_l02_03",
  "utt_l03_01",
  "utt_l05_01",
  "utt_l05_02",
  "utt_l05_03",
  "utt_l05_04",
  "utt_l06_01",
  "utt_l06_02",
  "utt_l07_01",
  "utt_l08_01",
  "utt_l08_02",
  "utt_l09_03",
  "utt_c12_01",
  "utt_h04_01",
  "utt_c01_01",
  "utt_h03_01",
  "utt_b06_01",
  "utt_b07_02",
  "utt_b10_02",
  "utt_c09_01",
  "utt_s02_02",
  "utt_b09_01",
  "utt_b08_02",
  "utt_s02_01",
  ...lineTurns,
  "utt_c10_01",
  ...batchTurns,
  ...splitTurns.flatMap((turn) => [turn, turn]),
];
// The recordings that were not made at the normal speed of the model.
const speeds = {
  utt_g01_01: "1.1",
  utt_l03_02: "0.95",
  utt_b08_01: "1.2",
  utt_b11_02: "1.1",
  utt_s04_01: "1.1",
  utt_h02_01: "1.15",
};
const speedArg = (speed) => `--kokoro-length-scale=${speed}`;
// The only recordings that were made with an extra lexicon, each with its own
// file. A file has one line per word, with sounds of the pinned model for it. For
// 地點 these are the ones of 地点. A comma before or after a word is the pause of
// the model. `voice` and `speeds` name the rest of the recipe.
const lexicons = [
  {
    caseId: "VA-G09",
    turnId: "utt_g09_02",
    file: "zh-tw-location.txt",
    voice: 68,
    word: "地點",
    text: "地點 ㄉ ㄧ 4 ㄉ 言 3\n",
    otherReading: ["ㄧ 4", "ㄜ 5"],
  },
  {
    caseId: "VA-B06",
    turnId: "utt_b06_02",
    file: "zh-tw-b06-boundary.txt",
    voice: 68,
    word: "一筆單",
    text: "一筆單 ㄧ 4 ㄅ ㄧ 3 ㄉ ㄢ 1 ,\n",
    otherReading: [" 1 ,", " 1"],
  },
  {
    caseId: "VA-C10",
    turnId: "utt_c10_01",
    file: "zh-tw-c10-before.txt",
    voice: 68,
    word: "一般車",
    text: "一般車 , ㄧ 4 ㄅ ㄢ 1 ㄔ ㄜ 1\n",
    otherReading: [" , ㄧ", " ㄧ"],
  },
  {
    caseId: "VA-L03",
    turnId: "utt_l03_02",
    file: "zh-tw-l03-02.txt",
    voice: 52,
    word: "改十點",
    text: "改十點 ㄍ ㄞ 3 , ㄕ 十 2 ㄉ 言 3\n",
    otherReading: [" , ㄕ", " ㄕ"],
  },
  {
    caseId: "VA-B08",
    turnId: "utt_b08_01",
    file: "zh-tw-b08-01.txt",
    voice: 3,
    word: "眼鏡盒",
    text: "補充 ㄅ ㄨ 3 ㄔ 中 1 ,\n眼鏡盒 言 3 ㄐ 应 4 ㄏ ㄜ 2 ,\n",
    otherReading: ["ㄏ ㄜ 2", "ㄏ ㄜ 5"],
  },
  {
    caseId: "VA-B10",
    turnId: "utt_b10_01",
    file: "zh-tw-b10-01.txt",
    voice: 68,
    word: "重複",
    text: "重複 ㄔ 中 2 ㄈ ㄨ 4\n那筆車資 ㄋ ㄚ 4 ㄅ ㄧ 3 , ㄔ ㄜ 1 ㄗ ㄭ 1 ,\n",
    otherReading: ["ㄔ 中 2", "ㄓ 中 4"],
  },
  {
    caseId: "VA-B11",
    turnId: "utt_b11_02",
    file: "zh-tw-b11-02.txt",
    voice: 100,
    word: "重訂",
    text: "重訂 ㄔ 中 2 ㄉ 应 4\n再照這樣 ㄗ ㄞ 4 ㄓ ㄠ 4 ㄓ ㄜ 4 阳 4 ,\n先確認 ㄒ 言 1 ㄑ 月 4 ㄖ ㄣ 4 ,\n",
    otherReading: ["ㄔ 中 2", "ㄓ 中 4"],
  },
  {
    caseId: "VA-S04",
    turnId: "utt_s04_01",
    file: "zh-tw-s04-01.txt",
    voice: 90,
    word: "即時車資",
    text: "這趟 ㄓ ㄜ 4 ㄊ ㄤ 4 ,\n即時車資 ㄐ ㄧ 2 ㄕ 十 2 ㄔ ㄜ 1 ㄗ ㄭ 1 ,\n現在 ㄒ 言 4 ㄗ ㄞ 4 ,\n多少 ㄉ 我 1 ㄕ ㄠ 3\n",
    otherReading: ["ㄊ ㄤ 4", "ㄊ ㄤ 1"],
  },
  {
    caseId: "VA-G02",
    turnId: "utt_g02_02",
    file: "zh-tw-tongyice.txt",
    voice: 68,
    word: "同一側",
    text: "同一側 ㄊ 中 2 ㄧ 2 ㄘ ㄜ 4\n",
    otherReading: ["ㄧ 2", "ㄧ 4"],
  },
];
const ttsCount = espeakTurns.length + kokoroTurns.length;
const segmentIn = ({ turn_id, segment }) =>
  splitRows.find(
    ({ turnId, role }) => turnId === turn_id && role === segment?.role,
  );
const sourceTypes = [...Array(ttsCount).fill("synthetic_tts"), "noise_overlay"];
const manifestFor = (...utterances) => ({
  schema_version: "1.0.0",
  utterances,
});
const opaque = (prefix, serial) =>
  `${prefix}_${sha256(String(serial)).slice(0, 32)}`;

function wavFor(sample, { frames = 481, rate = 8000, channels = 1 } = {}) {
  const audio = Buffer.alloc(44 + frames * channels * 2);
  audio.write("RIFF", 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(channels, 22);
  audio.writeUInt32LE(rate, 24);
  audio.writeUInt32LE(rate * channels * 2, 28);
  audio.writeUInt16LE(channels * 2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  for (let i = 0; i < frames * channels; i += 1) {
    audio.writeInt16LE(sample(i), 44 + i * 2);
  }
  return audio;
}

function controlledFixture({ isConsentCurrent = () => true } = {}) {
  const objects = new Map();
  const reads = [];
  const controlledStore = {
    bucket,
    isConsentCurrent,
    read(location) {
      reads.push(location);
      return objects.get(location);
    },
  };
  function store(bytes, ext) {
    const hash = sha256(bytes);
    const location = `gs://${bucket}/voice-audio-e2e/${hash}.${ext}#1`;
    objects.set(location, bytes);
    return { location, sha256: hash };
  }
  function entry(serial, overrides = {}, wavBytes) {
    // Generated tones exercise the validator with no recordings or storage I/O.
    const original =
      wavBytes ??
      wavFor((sample) => ((sample * (serial + 17)) % 2000) * 16 - 16000);
    const { bytes, originalFormat, transcodedFormat } =
      transcodeWavToPcmu(original);
    const identity = {
      utterance_id: opaque("utt", serial),
      speaker_id: opaque("spk", serial),
      script_family_id: opaque("script", serial),
      recording_session_id: opaque("rec", serial),
      language_stratum: "cmn_tw_mandarin",
      case_id: "VA-L01",
      turn_id: "utt_l01_01",
      partition: "final_holdout",
      ...overrides,
    };
    // Consent names the line of a turn with two of them, as flat claims.
    const { segment, ...claimed } = identity;
    const wav = { ...originalFormat, ...store(original, "wav") };
    const pcmu = { ...transcodedFormat, ...store(bytes, "ulaw") };
    const claims = Buffer.from(
      JSON.stringify({
        ...claimed,
        ...(segment && {
          segment_scenario: segment.scenario,
          segment_role: segment.role,
        }),
        original_sha256: wav.sha256,
        transcoded_sha256: pcmu.sha256,
        status: "granted",
        license,
        scope: "voice_audio_e2e",
      }),
    );
    return {
      ...identity,
      source_type: "human_consented",
      source_ref: "controlled_recording_registry",
      synthesis: null,
      rights: {
        status: "granted",
        license,
        consent_evidence: store(claims, "json"),
      },
      speech_rate: "normal",
      accent: "northern_tw",
      noise_profile: "quiet_indoor",
      original: wav,
      transcoded: pcmu,
      scoring_only: { semantic_tags: ["time"] },
    };
  }
  return { entry, controlledStore, reads, objects };
}

test("README speech counts match registered turns by generator", () => {
  const notes = readFileSync(new URL("README.md", here), "utf8");
  const speech = checkedIn().utterances.filter(
    (entry) => entry.source_type === "synthetic_tts",
  );
  const espeak = speech.filter((entry) =>
    entry.synthesis.version.startsWith("espeak-ng "),
  ).length;
  const kokoro = speech.filter((entry) =>
    entry.synthesis.version.includes("kokoro"),
  ).length;
  assert.equal(espeak + kokoro, speech.length);
  const turns = new Set(speech.map(({ turn_id }) => turn_id)).size;
  assert.ok(
    notes.includes(
      `目前 seed 涵蓋 ${turns} 個音訊輪次，共 ${speech.length} 段語音，其中 ${espeak} 段由 eSpeak 合成，${kokoro} 段由 Kokoro 合成。`,
    ),
    "update README counts from the current synthetic speech manifest",
  );
});

test("checked-in speech and noise validate and release only playback fields", async () => {
  const { playbackAssets, humanHoldout } = await validateCorpus(checkedIn());
  assert.deepEqual(
    playbackAssets.map(({ source_type }) => source_type),
    sourceTypes,
  );
  for (const asset of playbackAssets) {
    assert.equal(asset.transcoded.frame_count % 160, 0);
    for (const key of ["scoring_only", "rights", "speaker_id", "synthesis"]) {
      assert.equal(Object.hasOwn(asset, key), false);
    }
    // Only a turn with two lines says which one this is, for the compiler.
    assert.deepEqual(
      asset.segment,
      splitTurns.includes(asset.turn_id)
        ? {
            scenario: segmentIn(asset).scenario,
            role: segmentIn(asset).role,
          }
        : undefined,
    );
    assert.equal(
      Object.hasOwn(asset, "segment"),
      splitTurns.includes(asset.turn_id),
    );
  }
  assert.equal(humanHoldout.min_samples, 130);
  assert.equal(humanHoldout.human_samples, 0);
  assert.equal(humanHoldout.all_strata_meet_minima, false);
  await assert.rejects(
    validateCorpus(checkedIn(), { requireHumanHoldout: true }),
    /human_holdout_minima_unmet/,
  );
  const relabeled = checkedIn();
  for (const entry of relabeled.utterances) entry.partition = "final_holdout";
  assert.equal((await validateCorpus(relabeled)).humanHoldout.human_samples, 0);
});

test("only consented final speech enters human_holdout, independent of script partition", async () => {
  const { entry, controlledStore } = controlledFixture();
  const manifest = checkedIn();
  for (const row of manifest.utterances) row.partition = "final_holdout";
  const mixed = {
    language_stratum: "code_switched_intra_sentential",
    case_id: "VA-M01",
    turn_id: "utt_m01_01",
  };
  manifest.utterances.push(
    entry(1, { ...mixed, partition: "dev_tuning" }),
    entry(2, mixed),
  );
  const { sourceCounts, humanHoldout } = await validateCorpus(manifest, {
    controlledStore,
  });
  assert.deepEqual(sourceCounts, {
    synthetic: ttsCount,
    human_tuning: 1,
    human_holdout: 1,
  });
  assert.equal(humanHoldout.human_samples, 1);
  assert.equal(
    humanHoldout.strata.find((s) => s.stratum_id === mixed.language_stratum)
      .human_samples,
    1,
  );
});

test("a Mandarin TTS recording cannot be relabeled as mixed, regional or noisy speech", async () => {
  for (const patch of [
    { language_stratum: "code_switched_intra_sentential" },
    { language_stratum: "cross_turn_language_switch" },
    { accent: "southern_tw" },
    { noise_profile: "street_traffic" },
    { speech_rate: "slow" },
  ]) {
    const [speech] = checkedIn().utterances;
    await assert.rejects(
      validateCorpus(
        manifestFor({ ...speech, partition: "final_holdout", ...patch }),
      ),
      /tts_recipe_stratum_mismatch/,
    );
  }
});

const metadataRejections = [
  [
    "self-declared human holdout label",
    (entry) => {
      entry.source_label = "human_holdout";
    },
    /manifest_schema_invalid/,
  ],
  [
    "unknown case",
    (entry) => {
      entry.case_id = "VA-Z99";
    },
    /unknown_case/,
  ],
  [
    "different case's turn",
    (entry) => {
      entry.turn_id = "utt_r05_01";
    },
    /unknown_audio_turn/,
  ],
  [
    "original SHA-256 mismatch",
    (entry) => {
      entry.original.sha256 = "0".repeat(64);
    },
    /asset_sha256_mismatch/,
  ],
  [
    "unrelated synthesis input hash",
    (entry) => {
      entry.synthesis.input_sha256 = sha256("unrelated input");
    },
    /synthesis_input_sha256_mismatch/,
  ],
  [
    "unapproved TTS command",
    (entry) => {
      entry.synthesis.command = entry.synthesis.command.replace(
        "-s 165",
        "-s 180",
      );
    },
    /manifest_schema_invalid/,
  ],
  [
    "unapproved TTS version",
    (entry) => {
      entry.synthesis.version = "espeak-ng 1.52";
    },
    /manifest_schema_invalid/,
  ],
  [
    "TTS for an unregistered turn even with its correct script hash",
    (entry) => {
      entry.case_id = "VA-B07";
      entry.turn_id = "utt_b07_01";
      entry.synthesis.input_sha256 = sha256(
        synthesisInput(entry.source_ref, entry.case_id, entry.turn_id),
      );
    },
    /tts_recipe_audio_mismatch/,
  ],
  [
    "false measured duration",
    (entry) => {
      entry.original.duration_ms += 1;
    },
    /original_format_mismatch/,
  ],
  [
    "human classification with synthetic provenance",
    (entry) => {
      entry.source_type = "human_consented";
    },
    /manifest_schema_invalid/,
  ],
  [
    "noise classification with speech synthesis",
    (entry) => {
      entry.source_type = "noise_overlay";
    },
    /manifest_schema_invalid/,
  ],
  [
    "scoring transcript",
    (entry) => {
      entry.scoring_only.transcript = "fixture";
    },
    /manifest_schema_invalid/,
  ],
];

for (const [label, mutate, error] of metadataRejections) {
  test(`rejects ${label}`, async () => {
    const manifest = checkedIn();
    mutate(manifest.utterances[0]);
    await assert.rejects(validateCorpus(manifest), error);
  });
}

test("still rejects invalid audio when the manifest hash matches the bytes", async (t) => {
  const assetRoot = mkdtempSync(join(tmpdir(), "voice-corpus-test-"));
  t.after(() => rmSync(assetRoot, { recursive: true, force: true }));
  mkdirSync(join(assetRoot, "seeds"));
  const entry = checkedIn().utterances[0];
  const target = readFileSync(new URL(entry.transcoded.location, here));
  const targetPath = join(assetRoot, entry.transcoded.location);
  const originalPath = join(assetRoot, entry.original.location);
  writeFileSync(targetPath, target);
  for (const [bytes, error] of [
    [Buffer.alloc(0), /empty_asset/],
    [wavFor(() => 0, { frames: 0 }), /empty_wav_audio/],
    [wavFor(() => 0), /empty_wav_audio/],
    [wavFor((i) => (i === 0 ? -32768 : i)), /clipped_wav_audio/],
    [wavFor((i) => (i === 0 ? 32766 : i)), /clipped_pcmu_audio/],
    [wavFor((i) => i).subarray(0, -1), /invalid_riff_wave/],
  ]) {
    writeFileSync(originalPath, bytes);
    entry.original.sha256 = sha256(bytes);
    await assert.rejects(
      validateCorpus(manifestFor(entry), { assetRoot }),
      error,
    );
  }
  const original = readFileSync(new URL(entry.original.location, here));
  writeFileSync(originalPath, original);
  entry.original.sha256 = sha256(original);
  target[0] ^= 1;
  writeFileSync(targetPath, target);
  entry.transcoded.sha256 = sha256(target);
  await assert.rejects(
    validateCorpus(manifestFor(entry), { assetRoot }),
    /transcode_bytes_mismatch/,
  );
});

for (const [tag, offset, error] of [
  ["RIFF", 0, /invalid_riff_wave/],
  ["WAVE", 8, /invalid_riff_wave/],
  ["fmt ", 12, /unsupported_wav_format/],
  ["data", 36, /empty_wav_audio/],
]) {
  test(`requires literal ${tag.trim()} bytes in the WAV source`, () => {
    for (let i = 0; i < 4; i += 1) {
      const bytes = wavFor((n) => n);
      bytes[offset + i] |= 0x80;
      assert.throws(() => transcodeWavToPcmu(bytes), error);
    }
  });
}

for (const [tag, offset, error] of [
  ["fmt ", 12, /duplicate_wav_format/],
  ["data", 36, /duplicate_wav_data/],
]) {
  test(`distinguishes unknown chunks from a second ${tag.trim()} chunk`, () => {
    const wav = wavFor((n) => n);
    const expected = transcodeWavToPcmu(wav);
    const chunk = Buffer.alloc(12);
    chunk.writeUInt32LE(3, 4);
    chunk.set([0x80, 0xff, 0x01], 8);
    for (const at of [offset, wav.length]) {
      const withChunk = () => {
        const bytes = Buffer.concat([
          wav.subarray(0, at),
          chunk,
          wav.subarray(at),
        ]);
        bytes.writeUInt32LE(bytes.length - 8, 4);
        return bytes;
      };
      chunk.write("JUNK");
      assert.deepEqual(transcodeWavToPcmu(withChunk()), expected);
      chunk.write(tag);
      assert.throws(() => transcodeWavToPcmu(withChunk()), error);
      chunk[0] |= 0x80;
      assert.deepEqual(transcodeWavToPcmu(withChunk()), expected);
    }
  });
}

test("converts 16k stereo to 8k mono and pads only the last packet", () => {
  const source = wavFor((i) => (i < 320 ? 1000 : -1000), {
    frames: 482,
    rate: 16000,
    channels: 2,
  });
  const { bytes, originalFormat, transcodedFormat } =
    transcodeWavToPcmu(source);
  assert.equal(originalFormat.sample_rate_hz, 16000);
  assert.equal(originalFormat.channels, 2);
  assert.equal(transcodedFormat.channels, 1);
  assert.equal(transcodedFormat.duration_ms, 40);
  assert.equal(bytes.length, 320);
  assert.notEqual(bytes[0], bytes[80]);
  assert.equal(bytes[240], bytes[80]);
  assert.ok(bytes.subarray(241).every((value) => value === 0xff));
});

for (const [label, index, sourceType] of [
  ["other-case speech", 1, "synthetic_tts"],
  ["procedural noise", sourceTypes.indexOf("noise_overlay"), "noise_overlay"],
]) {
  test(`rejects ${label} substituted for booking TTS with matching WAV and PCMU metadata`, async () => {
    const manifest = checkedIn();
    const { original, transcoded, source_type } = manifest.utterances[index];
    assert.equal(source_type, sourceType);
    manifest.utterances[0] = {
      ...manifest.utterances[0],
      original,
      transcoded,
    };
    await assert.rejects(
      validateCorpus(manifest),
      /utterances\[0\]: tts_recipe_audio_mismatch/,
    );
  });
}

test("every registered TTS script is its own audio turn verbatim or that turn's reviewed line", async () => {
  const cases = JSON.parse(
    readFileSync(
      new URL("../voice-customer-service/cases-86.json", here),
      "utf8",
    ),
  ).cases;
  const speech = checkedIn().utterances.filter(
    ({ source_ref }) => source_ref === "cases_86",
  );
  assert.deepEqual(
    speech.map(({ turn_id }) => turn_id),
    [
      "utt_l01_01",
      "utt_b01_01",
      "utt_b01_02",
      "utt_b02_01",
      "utt_b02_02",
      "utt_b03_01",
      "utt_b03_02",
      "utt_b04_01",
      "utt_b04_02",
      "utt_c04_01",
      "utt_g01_01",
      "utt_g01_02",
      "utt_g04_01",
      "utt_g05_01",
      "utt_g05_02",
      "utt_l01_02",
      "utt_l01_03",
      "utt_c02_01",
      "utt_c02_02",
      "utt_c03_01",
      "utt_c03_02",
      "utt_c05_01",
      "utt_h05_01",
      "utt_h08_01",
      ...kokoroTurns.slice(kokoroTurns.indexOf("utt_l02_02")),
    ],
  );
  for (const { case_id, turn_id, segment, synthesis } of speech) {
    const turn = cases
      .find((row) => row.case_id === case_id)
      .reproducible_inputs.turns_or_steps.find(
        ({ source_utterance_ref }) => source_utterance_ref === turn_id,
      );
    const row =
      segmentIn({ turn_id, segment }) ??
      callerLines.find(({ turnId }) => turnId === turn_id);
    assert.equal(
      row !== undefined,
      [...lineTurns, ...splitTurns].includes(turn_id),
      turn_id,
    );
    if (row) {
      // The script keeps its cue, and only the reviewed line was spoken.
      assert.equal(row.scriptSha256, sha256(turn.content_or_event), turn_id);
      assert.equal(synthesis.input_sha256, row.spokenSha256, turn_id);
      assert.notEqual(row.spokenSha256, row.scriptSha256, turn_id);
    } else
      assert.equal(
        synthesis.input_sha256,
        sha256(turn.content_or_event),
        turn_id,
      );
  }
});

// Both turns are registered here, so neither the turn lookup nor the script
// hash can reject the pair. Only the recipe binding catches the wrong audio.
test("rejects registered TTS clips moved to another registered turn or swapped in pairs", async () => {
  const speech = checkedIn().utterances.filter(
    ({ source_type }) => source_type === "synthetic_tts",
  );
  for (const [i, entry] of speech.entries()) {
    const other = speech[(i + 1) % speech.length];
    const { case_id, turn_id, segment, source_ref, synthesis } = other;
    const wrongTurn = {
      ...entry,
      case_id,
      turn_id,
      source_ref,
      synthesis,
      ...(segment && { segment }),
    };
    if (!segment) delete wrongTurn.segment;
    await assert.rejects(
      validateCorpus(manifestFor(wrongTurn)),
      /utterances\[0\]: tts_recipe_audio_mismatch/,
      `${entry.turn_id} as ${turn_id}`,
    );

    const audioOf = ({ original, transcoded }) => ({ original, transcoded });
    const swapped = checkedIn();
    const at = (id) =>
      swapped.utterances.findIndex((row) => row.utterance_id === id);
    const [a, b] = [at(entry.utterance_id), at(other.utterance_id)];
    Object.assign(swapped.utterances[a], audioOf(other));
    Object.assign(swapped.utterances[b], audioOf(entry));
    await assert.rejects(
      validateCorpus(swapped),
      new RegExp(
        `utterances\\[${Math.min(a, b)}\\]: tts_recipe_audio_mismatch`,
      ),
      `${entry.turn_id} swapped with ${turn_id}`,
    );
  }
});

test("a turn with two lines needs both labels of the recorded line", async () => {
  const { utterances } = checkedIn();
  const split = utterances.filter(({ segment }) => segment);
  assert.deepEqual(
    split.map(({ turn_id, segment, original, synthesis }) => [
      turn_id,
      segment.scenario,
      segment.role,
      original.location,
      /--sid=(\d+)/u.exec(synthesis.command)[1],
    ]),
    [
      [
        "utt_b05_01",
        "inside_free_window",
        "fee_question_no_commit",
        "seeds/b05-free-fee-question.wav",
        "78",
      ],
      [
        "utt_b05_01",
        "inside_free_window",
        "after_verified_playout",
        "seeds/b05-free-confirm.wav",
        "78",
      ],
      [
        "utt_b05_02",
        "late_cancel_brand_b",
        "fee_question_no_commit",
        "seeds/b05-late-fee-question.wav",
        "68",
      ],
      [
        "utt_b05_02",
        "late_cancel_brand_b",
        "after_verified_playout",
        "seeds/b05-late-confirm.wav",
        "68",
      ],
      ["utt_g03_01", "not_entrance", "caller", "seeds/g03-main.wav", "68"],
      [
        "utt_g03_01",
        "separate_rear_entrance_case",
        "separate_rear_entrance_case",
        "seeds/g03-rear-entrance.wav",
        "68",
      ],
      ["utt_c06_01", "bystander", "bystander", "seeds/c06-bystander.wav", "93"],
      [
        "utt_c06_01",
        "aside_to_family",
        "aside_to_family",
        "seeds/c06-aside-to-family.wav",
        "68",
      ],
    ],
  );
  const labels = split.map(({ segment }) => segment);
  const scenarios = [...new Set(labels.map(({ scenario }) => scenario))];
  const roles = [...new Set(labels.map(({ role }) => role))];
  for (const row of split) {
    const refused = (segment, code) =>
      assert.rejects(
        validateCorpus(manifestFor({ ...row, segment })),
        new RegExp(code),
        `${row.original.location} as ${JSON.stringify(segment)}`,
      );
    const { segment: own, ...unlabelled } = row;
    await validateCorpus(manifestFor(row));
    await assert.rejects(
      validateCorpus(manifestFor(unlabelled)),
      /utterances\[0\]: segment_required/,
    );
    for (const scenario of scenarios)
      for (const role of roles) {
        if (scenario === own.scenario && role === own.role) continue;
        const elsewhere = splitRows.some(
          (segment) =>
            segment.turnId === row.turn_id &&
            segment.scenario === scenario &&
            segment.role === role,
        );
        await refused(
          { scenario, role },
          elsewhere
            ? "synthesis_input_sha256_mismatch"
            : "segment_unknown_for_turn",
        );
      }
    for (const segment of [
      null,
      "caller",
      {},
      { scenario: own.scenario },
      { role: own.role },
      { ...own, role: "另測" },
      { ...own, scenario: "waiver" },
      { ...own, expected: "cancel_booking" },
    ])
      await refused(segment, "manifest_schema_invalid");
  }
  // "確認取消。" is the same line in both calls, so only the recording differs.
  const [, free, , late] = split;
  assert.equal(free.synthesis.input_sha256, late.synthesis.input_sha256);
  for (const [row, other] of [
    [free, late],
    [late, free],
  ])
    await assert.rejects(
      validateCorpus(
        manifestFor({
          ...row,
          original: other.original,
          transcoded: other.transcoded,
        }),
      ),
      /tts_recipe_audio_mismatch/,
    );
  // No other turn takes a label, not even the third call of the same case.
  for (const turnId of [
    ...["utt_b05_03", "utt_b01_02", "utt_c06_02"],
    ...["utt_b06_01", "utt_b06_02", "utt_c10_01"],
  ])
    for (const segment of labels)
      await assert.rejects(
        validateCorpus(
          manifestFor({
            ...utterances.find(({ turn_id }) => turn_id === turnId),
            segment,
          }),
        ),
        /segment_unknown_for_turn/,
      );
});

test("consent for a human recording names the line it is, not just the turn", async () => {
  const { entry, controlledStore } = controlledFixture();
  const turn = { case_id: "VA-B05", turn_id: "utt_b05_01" };
  const [question, answer] = callerSegments.map(({ scenario, role }) => ({
    scenario,
    role,
  }));
  const validate = (row) =>
    validateCorpus(manifestFor(row), { controlledStore });
  const row = entry(1, { ...turn, segment: question });
  const { playbackAssets } = await validate(row);
  assert.deepEqual(playbackAssets[0].segment, question);
  await assert.rejects(
    validate({ ...row, segment: answer }),
    /consent_claims_mismatch/,
  );
  await assert.rejects(validate(entry(2, turn)), /segment_required/);
  // A turn with one line has no such claim, as before.
  await assert.rejects(
    validate(entry(3, { segment: question })),
    /segment_unknown_for_turn/,
  );
});

// Replacing one side of a clip must fail the whole manifest, both when the
// stored bytes no longer match the hash and when the row is updated to match.
test("rejects the full manifest when either file of a DEV-12 or Kokoro clip is replaced", async (t) => {
  const assetRoot = mkdtempSync(join(tmpdir(), "voice-corpus-test-"));
  t.after(() => rmSync(assetRoot, { recursive: true, force: true }));
  for (const name of ["seeds", ...lexicons.map(({ file }) => file)])
    cpSync(new URL(name, here), join(assetRoot, name), { recursive: true });
  const { utterances } = checkedIn();
  await validateCorpus(manifestFor(...utterances), { assetRoot });
  let last = -1;
  for (const turnId of [
    "utt_l01_02",
    "utt_c02_01",
    "utt_c03_01",
    "utt_c03_02",
    ...kokoroTurns,
  ]) {
    // Both recordings of a turn with two lines, one after the other.
    const index = utterances.findIndex(
      ({ turn_id }, at) =>
        turn_id === turnId && !(at <= last && splitTurns.includes(turnId)),
    );
    if (splitTurns.includes(turnId)) last = index;
    const entry = utterances[index];
    assert.equal(entry.source_type, "synthetic_tts", turnId);
    assert.equal(entry.partition, "dev_tuning", turnId);
    const donor = utterances[index - 1];
    for (const side of ["original", "transcoded"]) {
      const path = join(assetRoot, entry[side].location);
      const bytes = readFileSync(path);
      writeFileSync(path, readFileSync(new URL(donor[side].location, here)));
      await assert.rejects(
        validateCorpus(checkedIn(), { assetRoot }),
        new RegExp(`utterances\\[${index}\\]: asset_sha256_mismatch`),
        `${turnId} ${side}`,
      );
      const rehashed = checkedIn();
      rehashed.utterances[index][side] = {
        ...donor[side],
        location: entry[side].location,
      };
      await assert.rejects(
        validateCorpus(rehashed, { assetRoot }),
        new RegExp(
          `utterances\\[${index}\\]: (transcoded_format|transcode_bytes)_mismatch`,
        ),
        `${turnId} ${side} rehashed`,
      );
      writeFileSync(path, bytes);
    }
  }
});

// The recording decides the generator, so a row cannot name another one.
test("rejects a TTS clip that claims another generator, voice or model", async () => {
  const speech = checkedIn().utterances.filter(
    ({ source_type }) => source_type === "synthetic_tts",
  );
  const kokoro = speech.filter(({ synthesis }) => synthesis.model_sha256);
  assert.deepEqual(
    kokoro.map(({ turn_id }) => turn_id),
    kokoroTurns,
  );
  assert.deepEqual(
    speech
      .filter(({ synthesis }) => !synthesis.model_sha256)
      .map(({ turn_id }) => turn_id),
    espeakTurns,
  );
  const [espeak] = speech;
  const relabel = (entry, recipe) =>
    validateCorpus(
      manifestFor({
        ...entry,
        synthesis: { ...recipe, input_sha256: entry.synthesis.input_sha256 },
      }),
    );
  await assert.rejects(
    relabel(espeak, kokoro[0].synthesis),
    /tts_recipe_audio_mismatch/,
  );
  for (const entry of kokoro) {
    const recipe = entry.synthesis;
    const { command } = recipe;
    await relabel(entry, recipe);
    await assert.rejects(
      relabel(entry, espeak.synthesis),
      /tts_recipe_audio_mismatch/,
      entry.turn_id,
    );
    const otherVoice = command.replace(/--sid=(\d+)/, (_, sid) =>
      sid === "3" ? "--sid=4" : "--sid=3",
    );
    assert.notEqual(otherVoice, command);
    const speed = speeds[entry.turn_id];
    const atSpeed = (value) =>
      command.replace(
        /( --kokoro-length-scale=\S+)? --num-threads=1/,
        `${value ? ` ${speedArg(value)}` : ""} --num-threads=1`,
      );
    assert.equal(atSpeed(speed), command, entry.turn_id);
    // Normal speed and every speed that another recording was made at.
    const otherSpeeds = [
      ...new Set([undefined, ...Object.values(speeds)]),
    ].filter((value) => value !== speed);
    assert.equal(otherSpeeds.length, 4);
    for (const changed of [otherVoice, ...otherSpeeds.map(atSpeed)])
      await assert.rejects(
        relabel(entry, { ...recipe, command: changed }),
        /tts_recipe_audio_mismatch/,
        entry.turn_id,
      );
    for (const patch of [
      { model_sha256: "0".repeat(64) },
      { model_sha256: undefined },
      { version: "sherpa-onnx 2.0.5 with kokoro-multi-lang-v1_1" },
      { command: command.replace("--num-threads=1", "--num-threads=2") },
      { command: command.replace(/--sid=\d+/, "--sid=103") },
      ...["1.3", "1.25", "0.9", "1.10", "1"].map((value) => ({
        command: atSpeed(value),
      })),
    ]) {
      await assert.rejects(
        relabel(entry, { ...recipe, ...patch }),
        /manifest_schema_invalid/,
        entry.turn_id,
      );
    }
  }
});

const numberRules = synthesisRecipe({
  kokoroVoice: 68,
  kokoroArgs: [numberRulesArg],
}).rule_files;

test("number rule files are pinned and only count for the command that used them", async () => {
  assert.throws(
    () =>
      synthesisRecipe({
        kokoroVoice: 68,
        kokoroArgs: ["--tts-rule-fsts=other.fst"],
      }),
    /recipe_file_unpinned:other\.fst/,
  );
  const g01 = checkedIn().utterances.find(
    ({ turn_id }) => turn_id === "utt_g01_01",
  );
  for (const [rule_files, error] of [
    [numberRules, /tts_recipe_audio_mismatch/],
    [{}, /manifest_schema_invalid/],
    [
      { ...numberRules, "number-zh.fst": "0".repeat(64) },
      /manifest_schema_invalid/,
    ],
    [
      { ...numberRules, "other.fst": "0".repeat(64) },
      /manifest_schema_invalid/,
    ],
  ])
    await assert.rejects(
      validateCorpus(
        manifestFor({ ...g01, synthesis: { ...g01.synthesis, rule_files } }),
      ),
      error,
    );
});

const lexiconBytes = ({ file }) => readFileSync(new URL(file, here));
const lexiconRecipe = (lexicon, { command, ...recipe }) => ({
  ...recipe,
  command: command.replace(
    /lexicon-zh\.txt(?:,zh-tw-[\w-]+\.txt)?/u,
    `lexicon-zh.txt,${lexicon.file}`,
  ),
  lexicon_files: { [lexicon.file]: sha256(lexiconBytes(lexicon)) },
});
const entryOf = ({ turnId }) =>
  checkedIn().utterances.find(({ turn_id }) => turn_id === turnId);

test("only the clips with a lexicon of their own were made with one", () => {
  const used = checkedIn().utterances.filter(
    ({ synthesis }) =>
      synthesis.lexicon_files || /zh-tw/u.test(synthesis.command),
  );
  assert.deepEqual(
    used.map(({ case_id, turn_id, synthesis }) => [
      case_id,
      turn_id,
      ...Object.keys(synthesis.lexicon_files),
    ]),
    lexicons.map(({ caseId, turnId, file }) => [caseId, turnId, file]),
  );
});

for (const lexicon of lexicons) {
  const { caseId, turnId, file, voice, word, text, otherReading } = lexicon;
  const others = lexicons.filter((one) => one !== lexicon);

  test(`${file} holds reviewed words and belongs to the ${caseId} clip alone`, async () => {
    assert.equal(lexiconBytes(lexicon).toString(), text);
    const words = text
      .trimEnd()
      .split("\n")
      .map((line) => line.split(" ")[0]);
    assert.ok(words.includes(word));
    assert.equal(new Set(words).size, words.length);
    for (const one of words)
      assert.ok(callerScript(caseId, turnId).includes(one), one);
    const own = entryOf(lexicon);
    assert.deepEqual(own.synthesis, {
      ...lexiconRecipe(
        lexicon,
        synthesisRecipe({
          kokoroVoice: voice,
          kokoroArgs: speeds[turnId] ? [speedArg(speeds[turnId])] : [],
        }),
      ),
      input_sha256: sha256(callerScript(caseId, turnId)),
    });

    const claim = (entry, synthesis) =>
      validateCorpus(
        manifestFor({
          ...entry,
          synthesis: { ...entry.synthesis, ...synthesis },
        }),
      );
    await claim(own, {});
    const speech = checkedIn().utterances.filter(
      ({ synthesis }) => synthesis.model_sha256,
    );
    for (const seed of ttsSeeds.filter(({ kokoroVoice }) => kokoroVoice)) {
      if (seed.turnId === turnId) continue;
      assert.throws(
        () => synthesisRecipe({ ...seed, kokoroLexicon: file }),
        new RegExp(`recipe_lexicon_not_approved:${file}:${seed.turnId}`),
      );
      const entry = speech.find(({ turn_id }) => turn_id === seed.turnId);
      await assert.rejects(
        claim(entry, lexiconRecipe(lexicon, entry.synthesis)),
        /tts_recipe_audio_mismatch/,
        seed.turnId,
      );
    }
    for (const otherTurn of [
      undefined,
      ...["utt_g09_01", "utt_b06_01", "utt_c10_02", "utt_c10_03"],
    ])
      assert.throws(
        () =>
          synthesisRecipe({
            turnId: otherTurn,
            kokoroVoice: 68,
            kokoroLexicon: file,
          }),
        /recipe_lexicon_not_approved/,
      );
    assert.throws(
      () =>
        synthesisRecipe({
          turnId,
          kokoroVoice: 68,
          kokoroLexicon: "other.txt",
        }),
      /recipe_file_unpinned:other\.txt/,
    );
  });

  test(`the ${caseId} clip needs its lexicon command and the fixed hash of ${file} together`, async () => {
    const own = entryOf(lexicon);
    const { command, lexicon_files, ...rest } = own.synthesis;
    const plain = command.replace(`,${file}`, "");
    assert.notEqual(plain, command);
    const swaps = others.map((other) => [
      other,
      lexiconRecipe(other, own.synthesis),
    ]);
    for (const [synthesis, error] of [
      [{ ...rest, command }, /tts_recipe_audio_mismatch/],
      [{ ...rest, command: plain, lexicon_files }, /tts_recipe_audio_mismatch/],
      [{ ...rest, command: plain }, /tts_recipe_audio_mismatch/],
      // Another approved lexicon, as a whole or in one of the two places.
      ...swaps.flatMap(([, swapped]) => [
        [swapped, /tts_recipe_audio_mismatch/],
        [{ ...swapped, lexicon_files }, /tts_recipe_audio_mismatch/],
        [{ ...swapped, command }, /tts_recipe_audio_mismatch/],
      ]),
      ...[
        {},
        { [file]: "0".repeat(64) },
        ...swaps.flatMap(([other, swapped]) => [
          { [file]: swapped.lexicon_files[other.file] },
          { ...lexicon_files, ...swapped.lexicon_files },
        ]),
        { ...lexicon_files, "other.txt": sha256(lexiconBytes(lexicon)) },
      ].map((files) => [
        { ...rest, command, lexicon_files: files },
        /manifest_schema_invalid/,
      ]),
      ...[
        ["other.txt", file],
        [`${file},${file}`, file],
        ...others.map((other) => [`${file},${other.file}`, file]),
        [`../${file}`, file],
        [`${file},lexicon-zh.txt`, `lexicon-zh.txt,${file}`],
      ].map(([to, from]) => [
        { ...rest, command: command.replace(from, to), lexicon_files },
        /manifest_schema_invalid/,
      ]),
    ])
      await assert.rejects(
        validateCorpus(manifestFor({ ...own, synthesis })),
        error,
        JSON.stringify(synthesis),
      );
  });

  test(`a missing or replaced ${file} refuses the whole manifest`, async (t) => {
    const assetRoot = mkdtempSync(join(tmpdir(), "voice-corpus-test-"));
    t.after(() => rmSync(assetRoot, { recursive: true, force: true }));
    cpSync(new URL("seeds", here), join(assetRoot, "seeds"), {
      recursive: true,
    });
    for (const other of others)
      writeFileSync(join(assetRoot, other.file), lexiconBytes(other));
    const { utterances } = checkedIn();
    const index = utterances.findIndex(({ turn_id }) => turn_id === turnId);
    const refused = (code, label) =>
      assert.rejects(
        validateCorpus(checkedIn(), { assetRoot }),
        new RegExp(`utterances\\[${index}\\]: ${code}`),
        label,
      );
    await refused("asset_unavailable", "missing");
    // The other recordings never used it.
    await validateCorpus(
      manifestFor(...utterances.filter((_, i) => i !== index)),
      { assetRoot },
    );

    const path = join(assetRoot, file);
    for (const [label, changed] of [
      ["empty", ""],
      ["another reading", text.replace(...otherReading)],
      ["another word", text.replace(word, "地址")],
      ["one more word", `${text}示例 ㄕ 十 4 ㄌ ㄧ 4\n`],
      ["no line end", text.trimEnd()],
      ...others.map((other) => [other.file, other.text]),
    ]) {
      assert.notEqual(changed, text, label);
      writeFileSync(path, changed);
      await refused(changed ? "asset_sha256_mismatch" : "empty_asset", label);
    }
    rmSync(path);
    symlinkSync(fileURLToPath(new URL(file, here)), path);
    await refused("asset_unavailable", "link");
    rmSync(path);
    writeFileSync(path, lexiconBytes(lexicon));
    await validateCorpus(checkedIn(), { assetRoot });
  });
}

// Each of the seven must stay what it is: the words of one turn, spoken once by a
// program. The turns without a recording are the ones a spare clip could fill.
test("a clip of the batch cannot fill another turn, change its command or claim a person", async () => {
  const { cases } = JSON.parse(
    readFileSync(
      new URL("../voice-customer-service/cases-86.json", here),
      "utf8",
    ),
  );
  const { utterances } = checkedIn();
  const heard = new Set(utterances.map(({ turn_id }) => turn_id));
  const missing = cases.flatMap(({ case_id, reproducible_inputs }) =>
    reproducible_inputs.turns_or_steps
      .filter(({ source_utterance_ref: turn }) => turn && !heard.has(turn))
      .map(({ source_utterance_ref: turn_id, content_or_event }) => ({
        case_id,
        turn_id,
        script: content_or_event,
      })),
  );
  assert.ok(missing.length > 0);
  const batch = batchTurns.map((id) =>
    utterances.find(({ turn_id }) => turn_id === id),
  );
  const refused = (row, error, label) =>
    assert.rejects(validateCorpus(manifestFor(row)), error, label);
  for (const [i, row] of batch.entries()) {
    const { turn_id, synthesis } = row;
    await validateCorpus(manifestFor(row));
    for (const { script, ...other } of missing) {
      const label = `${turn_id} as ${other.turn_id}`;
      const moved = { ...row, ...other };
      await refused(moved, /synthesis_input_sha256_mismatch/, label);
      // Taiwanese and mixed turns have no words that a program may speak.
      const words = synthesisInput(
        row.source_ref,
        other.case_id,
        other.turn_id,
      );
      const input_sha256 = sha256(words ?? script);
      await refused(
        { ...moved, synthesis: { ...synthesis, input_sha256 } },
        words ? /tts_recipe_audio_mismatch/ : /synthesis_input_sha256_mismatch/,
        label,
      );
    }
    const other = batch[(i + 1) % batch.length];
    const { original, transcoded } = other;
    await refused(
      { ...row, original, transcoded },
      /tts_recipe_audio_mismatch/,
      `audio of ${other.turn_id}`,
    );
    await refused(
      {
        ...row,
        synthesis: { ...other.synthesis, input_sha256: synthesis.input_sha256 },
      },
      /tts_recipe_audio_mismatch/,
      `recipe of ${other.turn_id}`,
    );
    const withoutRecipe = { ...row };
    delete withoutRecipe.synthesis;
    for (const claimed of [
      { ...row, source_type: "human_consented" },
      { ...withoutRecipe, source_type: "human_consented" },
      { ...row, source_label: "human_holdout" },
    ])
      await refused(claimed, /manifest_schema_invalid/, `${turn_id} human`);
  }
});

test("the C10 question is one recording of its own words and answers nothing", async () => {
  const c10 = Object.fromEntries(
    checkedIn()
      .utterances.filter(({ case_id }) => case_id === "VA-C10")
      .map((row) => [row.turn_id, row]),
  );
  // The reply within the 120 seconds still has no recording to stand in for.
  assert.deepEqual(Object.keys(c10), ["utt_c10_03", "utt_c10_01"]);
  const { utt_c10_01: question, utt_c10_03: expiredYes } = c10;
  const script = "等一下，請問一般車可以放兩件行李嗎？";
  assert.equal(callerScript("VA-C10", "utt_c10_01"), script);
  assert.equal(question.synthesis.input_sha256, sha256(script));
  assert.deepEqual(question.scoring_only.semantic_tags, []);
  assert.deepEqual(expiredYes.scoring_only.semantic_tags, ["confirmation"]);

  const refused = (rows, error, label) =>
    assert.rejects(validateCorpus(manifestFor(...rows)), error, label);
  for (const words of [
    script.replace("一般車", "一班車"),
    script.replace("兩件", "三件"),
    script.replace("可以", "不可以"),
    script.replace("等一下，", ""),
    `${script}好。`,
    callerScript("VA-C10", "utt_c10_02"),
    callerScript("VA-C10", "utt_c10_03"),
  ])
    await refused(
      [
        {
          ...question,
          synthesis: { ...question.synthesis, input_sha256: sha256(words) },
        },
      ],
      /synthesis_input_sha256_mismatch/,
      words,
    );

  // Neither recording can speak for another turn of the case.
  const audioOf = ({ original, transcoded }) => ({ original, transcoded });
  for (const [turn, words] of [
    ["utt_c10_02", callerScript("VA-C10", "utt_c10_02")],
    ["utt_c10_03", callerScript("VA-C10", "utt_c10_03")],
  ])
    for (const row of [question, expiredYes]) {
      if (row.turn_id === turn) continue;
      const moved = { ...row, turn_id: turn };
      await refused([moved], /synthesis_input_sha256_mismatch/, turn);
      const input_sha256 = sha256(words);
      await refused(
        [{ ...moved, synthesis: { ...row.synthesis, input_sha256 } }],
        /tts_recipe_audio_mismatch/,
        turn,
      );
    }
  await refused(
    [{ ...question, ...audioOf(expiredYes) }],
    /tts_recipe_audio_mismatch/,
    "the late reply as the question",
  );
  // Two recordings of other lengths, so the frame counts already disagree.
  for (const part of ["original", "transcoded"])
    await refused(
      [{ ...question, [part]: expiredYes[part] }],
      /transcoded_format_mismatch/,
      part,
    );
});

test("one synthetic recording cannot be listed twice under another ID", async () => {
  const { utterances } = checkedIn();
  for (const turnId of ["utt_c10_01", "utt_b05_01", "utt_l01_01"]) {
    const row = utterances.find(({ turn_id }) => turn_id === turnId);
    const twin = { ...row, utterance_id: `utt_${"0".repeat(32)}` };
    for (const rows of [
      [row, twin],
      [twin, ...utterances],
    ])
      await assert.rejects(
        validateCorpus(manifestFor(...rows)),
        /duplicate_synthetic_audio/,
        turnId,
      );
    await validateCorpus(manifestFor(twin));
    await assert.rejects(
      validateCorpus(manifestFor(row, row)),
      /duplicate_utterance_id/,
      turnId,
    );
  }
});

// Kokoro leaves Arabic digits out, so 松壽路20號 would be spoken without its
// number. A copy of the module registers a stand-in clip for each such turn.
test("a Kokoro clip of a script with a house number needs the number rules", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "voice-corpus-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const module = join(root, "tests/fixtures/voice-audio-e2e");
  mkdirSync(join(module, "booking-responses"), { recursive: true });
  for (const [from, to] of [
    ["../../../tools", "tools"],
    ["../voice-customer-service", "tests/fixtures/voice-customer-service"],
  ])
    symlinkSync(fileURLToPath(new URL(from, here)), join(root, to));
  for (const name of [
    "wav.mjs",
    "manifest.schema.json",
    "booking-responses/manifest.json",
  ])
    cpSync(new URL(name, here), join(module, name));

  const { utterances } = checkedIn();
  const clip = utterances.find(({ turn_id }) => turn_id === "utt_g05_02");
  const numbered = utterances.filter((row) => {
    const script = synthesisInput(
      row.source_ref,
      row.case_id,
      row.turn_id,
      row.segment?.role,
    );
    return row.source_type === "synthetic_tts" && /[0-9]/.test(script);
  });
  assert.deepEqual(
    numbered.map(({ turn_id }) => turn_id),
    ["utt_b01_01", "utt_b02_01", "utt_l01_02", "utt_c02_01"],
  );
  const slower = "--kokoro-length-scale=1.1";
  const sources = readFileSync(new URL("sources.mjs", here), "utf8");
  for (const [i, kokoroArgs] of [
    [],
    [slower],
    [numberRulesArg],
    [numberRulesArg, slower],
  ].entries()) {
    let changed = sources;
    for (const { turn_id, original, transcoded } of numbered)
      for (const [from, to] of [
        [
          `turnId: "${turn_id}",`,
          `$&kokoroVoice: 3, kokoroArgs: ${JSON.stringify(kokoroArgs)},`,
        ],
        [original.sha256, clip.original.sha256],
        [transcoded.sha256, clip.transcoded.sha256],
      ]) {
        assert.equal(changed.split(from).length, 2, from);
        changed = changed.replace(from, to);
      }
    // Another file name each time, because Node keeps imported modules.
    writeFileSync(join(module, `sources-${i}.mjs`), changed);
    writeFileSync(
      join(module, `validate-${i}.mjs`),
      readFileSync(new URL("validate.mjs", here), "utf8").replace(
        '"./sources.mjs"',
        `"./sources-${i}.mjs"`,
      ),
    );
    const copy = await import(
      pathToFileURL(join(module, `validate-${i}.mjs`)).href
    );
    for (const { turn_id, case_id, synthesis } of numbered) {
      const row = {
        ...clip,
        case_id,
        turn_id,
        synthesis: {
          ...synthesisRecipe({ kokoroVoice: 3, kokoroArgs }),
          input_sha256: synthesis.input_sha256,
        },
      };
      const validated = copy.validateCorpus(manifestFor(row), {
        assetRoot: fileURLToPath(here),
      });
      if (kokoroArgs.includes(numberRulesArg))
        assert.equal((await validated).playbackAssets.length, 1, turn_id);
      else
        await assert.rejects(
          validated,
          /utterances\[0\]: tts_script_numbers_skipped/,
          turn_id,
        );
      // Without a registered clip the rules prove nothing.
      await assert.rejects(
        validateCorpus(manifestFor(row)),
        /utterances\[0\]: tts_recipe_audio_mismatch/,
        turn_id,
      );
    }
  }
});

test("rejects a rehashed TTS WAV even when filenames, format and PCMU are unchanged", async (t) => {
  const assetRoot = mkdtempSync(join(tmpdir(), "voice-corpus-test-"));
  t.after(() => rmSync(assetRoot, { recursive: true, force: true }));
  mkdirSync(join(assetRoot, "seeds"));
  const entry = checkedIn().utterances[1];
  const wav = readFileSync(new URL(entry.original.location, here));
  // A one-bit PCM change can disappear in the lossy transcode.
  inspectWav(wav).pcm[0] ^= 1;
  const { bytes } = transcodeWavToPcmu(wav);
  assert.equal(sha256(bytes), entry.transcoded.sha256);
  writeFileSync(join(assetRoot, entry.original.location), wav);
  writeFileSync(join(assetRoot, entry.transcoded.location), bytes);
  entry.original.sha256 = sha256(wav);
  await assert.rejects(
    validateCorpus(manifestFor(entry), { assetRoot }),
    /tts_recipe_audio_mismatch/,
  );
});

test("rejects speech labeled as procedural noise even with matching audio metadata", async () => {
  const { utterances } = checkedIn();
  const [speech] = utterances;
  const noise = utterances[sourceTypes.indexOf("noise_overlay")];
  await assert.rejects(
    validateCorpus(
      manifestFor({
        ...noise,
        original: speech.original,
        transcoded: speech.transcoded,
      }),
    ),
    /noise_recipe_audio_mismatch/,
  );
});

test("human consent must be controlled, hash-bound, current and specific to the utterance and stratum", async () => {
  const fixture = controlledFixture({
    isConsentCurrent(evidence, claims) {
      assert.match(evidence.location, /\.json#1$/);
      assert.equal(claims.status, "granted");
      assert.equal(claims.scope, "voice_audio_e2e");
      return true;
    },
  });
  const entry = fixture.entry(1);
  const validate = (candidate, controlledStore = fixture.controlledStore) =>
    validateCorpus(manifestFor(candidate), { controlledStore });
  assert.equal((await validate(entry)).humanHoldout.human_samples, 1);
  await assert.rejects(
    validate(entry, {}),
    /human_controlled_store_and_consent_required/,
  );
  await assert.rejects(
    validate(entry, {
      ...fixture.controlledStore,
      bucket: "different-test-bucket",
    }),
    /unapproved_controlled_bucket/,
  );

  fixture.reads.length = 0;
  await assert.rejects(
    validate(entry, {
      ...fixture.controlledStore,
      isConsentCurrent: () => false,
    }),
    /human_consent_not_current/,
  );
  assert.deepEqual(fixture.reads, [entry.rights.consent_evidence.location]);
  await assert.rejects(
    validate({ ...entry, language_stratum: "nan_tw_taiwanese" }),
    /consent_claims_mismatch/,
  );
  await assert.rejects(
    validate({ ...entry, utterance_id: opaque("utt", 2) }),
    /consent_claims_mismatch/,
  );
  await assert.rejects(
    validate({
      ...entry,
      original: { ...entry.original, location: "seeds/private.wav" },
    }),
    /human_audio_requires_controlled_uri/,
  );
  await assert.rejects(
    validate({
      ...entry,
      rights: { ...entry.rights, consent_evidence: null },
    }),
    /manifest_schema_invalid/,
  );

  fixture.objects.set(
    entry.rights.consent_evidence.location,
    Buffer.from("{}"),
  );
  await assert.rejects(validate(entry), /asset_sha256_mismatch/);
});

test("speaker, script family, session and audio digests cannot cross partitions", async () => {
  const { controlledStore, entry, reads } = controlledFixture();
  const tuning = entry(1, { partition: "dev_tuning" });
  const holdout = entry(2);
  for (const field of [
    "speaker_id",
    "script_family_id",
    "recording_session_id",
  ]) {
    await assert.rejects(
      validateCorpus(
        manifestFor(tuning, { ...holdout, [field]: tuning[field] }),
        { controlledStore },
      ),
      new RegExp(`partition_overlap:${field}`),
    );
  }
  for (const field of ["original", "transcoded"]) {
    await assert.rejects(
      validateCorpus(
        manifestFor(tuning, { ...holdout, [field]: tuning[field] }),
        { controlledStore },
      ),
      new RegExp(`partition_overlap:${field}_sha256`),
    );
  }
  assert.deepEqual(reads, []);
  await assert.rejects(
    validateCorpus(
      manifestFor(holdout, { ...holdout, utterance_id: opaque("utt", 3) }),
      { controlledStore },
    ),
    /duplicate_human_audio/,
  );
  assert.deepEqual(reads, []);
});

// A manifest row for each retired eSpeak recording, as it was registered.
const retired = calibrationSeeds.map((seed) => {
  const file = (ext) =>
    readFileSync(new URL(`seeds/${seed.name}.${ext}`, here));
  const wav = file("wav");
  const { bytes, originalFormat, transcodedFormat } = transcodeWavToPcmu(wav);
  assert.deepEqual(bytes, file("ulaw"), seed.name);
  const row = checkedIn().utterances.find((it) => it.turn_id === seed.turnId);
  return {
    ...row,
    synthesis: { ...synthesisRecipe({}), input_sha256: seed.inputSha256 },
    original: {
      ...originalFormat,
      location: `seeds/${seed.name}.wav`,
      sha256: sha256(wav),
    },
    transcoded: {
      ...transcodedFormat,
      location: `seeds/${seed.name}.ulaw`,
      sha256: sha256(bytes),
    },
  };
});

test("retired eSpeak clips keep their exact bytes for calibration and cannot return as a caller", async () => {
  assert.deepEqual(
    retired.map(({ original, transcoded }) => [
      original.sha256,
      transcoded.sha256,
    ]),
    calibrationSeeds.map(({ wavSha256, pcmuSha256 }) => [
      wavSha256,
      pcmuSha256,
    ]),
  );
  const { utterances } = checkedIn();
  for (const row of retired) {
    const current = utterances.filter(({ turn_id }) => turn_id === row.turn_id);
    assert.equal(current.length, 1, row.turn_id);
    assert.ok(kokoroTurns.includes(row.turn_id), row.turn_id);
    assert.notEqual(current[0].transcoded.sha256, row.transcoded.sha256);
    await assert.rejects(
      validateCorpus(manifestFor(row)),
      /tts_recipe_audio_mismatch/,
      row.turn_id,
    );
  }
});

const minima = [
  ["cmn_tw_mandarin", 30, 6],
  ["nan_tw_taiwanese", 30, 6],
  ["code_switched_intra_sentential", 30, 6],
  ["cross_turn_language_switch", 20, 5],
  ["english_brand_and_place_mixed", 20, 5],
];

function holdoutAtMinima(entry) {
  let serial = 0;
  return minima.flatMap(([language_stratum, samples, speakers]) =>
    Array.from({ length: samples }, (_, i) =>
      entry(++serial, {
        language_stratum,
        speaker_id: opaque("spk", `${language_stratum}:${i % speakers}`),
      }),
    ),
  );
}

test("strict holdout requires all five strata and speaker minima independently", async () => {
  const { entry, controlledStore } = controlledFixture();
  const options = { controlledStore, requireHumanHoldout: true };
  const utterances = holdoutAtMinima(entry);
  const { humanHoldout } = await validateCorpus(
    manifestFor(...utterances),
    options,
  );
  assert.equal(humanHoldout.human_samples, 130);
  assert.deepEqual(
    humanHoldout.strata.map((s) => [
      s.stratum_id,
      s.human_samples,
      s.distinct_speakers,
    ]),
    minima,
  );
  await assert.rejects(
    validateCorpus(manifestFor(...utterances.slice(0, -1)), options),
    /human_holdout_minima_unmet/,
  );

  // Keep the total and per-stratum sample counts while reducing one stratum to one speaker.
  const underrepresented = utterances.slice(0, -20);
  for (let i = 0; i < 20; i += 1) {
    underrepresented.push(
      entry(utterances.length + i + 1, {
        language_stratum: "english_brand_and_place_mixed",
        speaker_id: opaque("spk", "one-speaker"),
      }),
    );
  }
  await assert.rejects(
    validateCorpus(manifestFor(...underrepresented), options),
    /human_holdout_minima_unmet/,
  );
});

for (const seed of [...checkedIn().utterances, ...retired]) {
  for (const rewrap of [false, true]) {
    const digest = rewrap ? "transcoded_sha256" : "original_sha256";
    test(`rejects human claims matching ${seed.case_id} ${seed.original.location} ${digest} even as sample 130`, async () => {
      const { entry, controlledStore } = controlledFixture();
      let wav = readFileSync(new URL(seed.original.location, here));
      if (rewrap) {
        wav = Buffer.concat([wav, Buffer.from("JUNK"), Buffer.alloc(4)]);
        wav.writeUInt32LE(wav.length - 8, 4);
      }
      // The mock registry binds the actual WAV and its transcode to a current grant.
      const claimed = entry(
        131,
        {
          case_id: seed.case_id,
          turn_id: seed.turn_id,
          ...(seed.segment && { segment: seed.segment }),
        },
        wav,
      );
      assert.equal(claimed.original.sha256 === seed.original.sha256, !rewrap);
      assert.equal(claimed.transcoded.sha256, seed.transcoded.sha256);
      const synthetic = { ...seed, partition: claimed.partition };
      const conflict = new RegExp(`human_audio_matches_synthetic:${digest}`);
      for (const rows of [
        [claimed],
        [claimed, synthetic],
        [synthetic, claimed],
      ]) {
        await assert.rejects(
          validateCorpus(manifestFor(...rows), { controlledStore }),
          conflict,
        );
      }

      // Leave one Mandarin slot open, with all speaker minima still satisfied.
      const base = holdoutAtMinima(entry).slice(1);
      const options = { controlledStore, requireHumanHoldout: true };
      await assert.rejects(
        validateCorpus(manifestFor(...base), options),
        /human_holdout_minima_unmet/,
      );
      await assert.rejects(
        validateCorpus(manifestFor(...base, claimed), options),
        conflict,
      );
    });
  }
}

test("checks both manifest digests in either order without excluding unrelated controlled audio", async () => {
  const { entry, controlledStore } = controlledFixture();
  const human = entry(1);
  const synthetic = {
    ...checkedIn().utterances[0],
    partition: human.partition,
  };
  const validate = (...rows) =>
    validateCorpus(manifestFor(...rows), { controlledStore });
  for (const key of ["original", "transcoded"]) {
    // A conflict outside the pinned seeds must be caught before any file reads.
    const conflicting = {
      ...synthetic,
      [key]: { ...synthetic[key], sha256: human[key].sha256 },
    };
    const conflict = new RegExp(`human_audio_matches_synthetic:${key}_sha256`);
    await assert.rejects(validate(human, conflicting), conflict);
    await assert.rejects(validate(conflicting, human), conflict);
  }
  const { playbackAssets, humanHoldout } = await validate(synthetic, human);
  assert.equal(playbackAssets.length, 2);
  assert.equal(humanHoldout.human_samples, 1);
});

const auxiliaryClips = JSON.parse(
  readFileSync(new URL("booking-responses/manifest.json", here), "utf8"),
).clips;

for (const clip of auxiliaryClips) {
  for (const rewrap of [false, true]) {
    const digest = rewrap ? "transcoded_sha256" : "original_sha256";
    test(`rejects human claims matching auxiliary ${clip.branch} ${clip.original.location} ${digest}`, async () => {
      const { entry, controlledStore } = controlledFixture();
      let wav = readFileSync(new URL(clip.original.location, here));
      if (rewrap) {
        wav = Buffer.concat([wav, Buffer.from("JUNK"), Buffer.alloc(4)]);
        wav.writeUInt32LE(wav.length - 8, 4);
      }
      const claimed = entry(
        132,
        { case_id: clip.case_id, turn_id: clip.turn_id },
        wav,
      );
      assert.equal(claimed.original.sha256 === clip.original.sha256, !rewrap);
      assert.equal(claimed.transcoded.sha256, clip.transcoded.sha256);
      const conflict = new RegExp(`human_audio_matches_synthetic:${digest}`);
      await assert.rejects(
        validateCorpus(manifestFor(claimed), { controlledStore }),
        conflict,
      );
      const base = holdoutAtMinima(entry).slice(1);
      await assert.rejects(
        validateCorpus(manifestFor(...base, claimed), {
          controlledStore,
          requireHumanHoldout: true,
        }),
        conflict,
      );
    });
  }
}
