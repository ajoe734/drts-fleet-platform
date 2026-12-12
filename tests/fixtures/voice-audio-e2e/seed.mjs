import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { hashOpaqueId } from "../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { SYNTHETIC_AUDIO_LICENSE } from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";
import { noiseRecipe, synthesisInput } from "./sources.mjs";
import { sha256, validateCorpus } from "./validate.mjs";
import { transcodeWavToPcmu } from "./wav.mjs";

const here = new URL(".", import.meta.url);
const voice = "cmn";
const ttsArgs = ["-b", "1", "-v", voice, "-s", "165", "-a", "75"];
const ttsCommand = `espeak-ng ${ttsArgs.join(" ")} -w <output.wav> -- <script>`;
const ttsVersion = "espeak-ng 1.51+dfsg-12build1 (Ubuntu noble amd64)";
const noiseCommand = "node tests/fixtures/voice-audio-e2e/seed.mjs --write";
const noiseVersion = "voice-audio-xorshift32-v1";

const catalog = [
  {
    name: "l01-booking-correction",
    caseId: "VA-L01",
    turnId: "utt_l01_01",
    source: "cases_86",
    semanticTags: [
      "date",
      "time",
      "dropoff_clue",
      "correction",
      "special_need",
    ],
  },
  {
    name: "r05-barge-in",
    caseId: "VA-R05",
    turnId: "utt_r05_01",
    source: "voice_d2_live_provider_3752",
    semanticTags: ["progress_inquiry"],
  },
  {
    name: "l01-procedural-noise",
    caseId: "VA-L01",
    turnId: "utt_l01_01",
    source: "procedural_noise",
    semanticTags: [],
  },
];

function noiseWav() {
  const { sampleRate, frames, amplitude } = noiseRecipe;
  const dataBytes = frames * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);

  let { state } = noiseRecipe;
  for (let i = 0; i < frames; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    wav.writeInt16LE((state & (2 * amplitude - 1)) - amplitude, 44 + i * 2);
  }
  return wav;
}

function toolsForSeed() {
  const binary = process.env.VOICE_CORPUS_ESPEAK_NG || "espeak-ng";
  const run = (args) =>
    execFileSync(binary, args, {
      encoding: "utf8",
      timeout: 8000,
      env: { ...process.env, LC_ALL: "C.UTF-8" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  if (!/^eSpeak NG text-to-speech: 1\.51\s/u.test(run(["--version"]))) {
    throw new Error("seed_espeak_version_mismatch");
  }
  return run;
}

const opaque = (prefix, value) =>
  `${prefix}_${hashOpaqueId(value).slice(0, 32)}`;

function buildSeed(seed, tmp, runEspeak) {
  const noise = seed.source === "procedural_noise";
  const input = synthesisInput(seed.source, seed.caseId, seed.turnId);
  if (!input) throw new Error("seed_source_input_unavailable");
  const wavFile = join(tmp, `${seed.name}.wav`);
  if (!noise) runEspeak([...ttsArgs, "-w", wavFile, "--", input]);
  const wav = noise ? noiseWav() : readFileSync(wavFile);
  const { bytes, originalFormat, transcodedFormat } = transcodeWavToPcmu(wav);

  return {
    wav,
    pcmu: bytes,
    entry: {
      utterance_id: opaque("utt", seed.name),
      case_id: seed.caseId,
      turn_id: seed.turnId,
      speaker_id: opaque("spk", noise ? noiseVersion : ttsVersion + voice),
      script_family_id: opaque("script", seed.name),
      recording_session_id: opaque("rec", noise ? noiseVersion : ttsVersion),
      partition: "dev_tuning",
      source_type: noise ? "noise_overlay" : "synthetic_tts",
      source_ref: seed.source,
      synthesis: {
        command: noise ? noiseCommand : ttsCommand,
        version: noise ? noiseVersion : ttsVersion,
        input_sha256: sha256(input),
      },
      rights: {
        status: "synthetic_test_only",
        license: SYNTHETIC_AUDIO_LICENSE,
        consent_evidence: null,
      },
      language_stratum: noise ? "not_applicable" : "cmn_tw_mandarin",
      accent: noise ? "not_applicable" : "synthetic_mandarin_unspecified",
      speech_rate: noise ? "not_applicable" : "normal",
      noise_profile: noise ? "synthetic_white_noise" : "quiet_indoor",
      original: {
        location: `seeds/${seed.name}.wav`,
        sha256: sha256(wav),
        ...originalFormat,
      },
      transcoded: {
        location: `seeds/${seed.name}.ulaw`,
        sha256: sha256(bytes),
        ...transcodedFormat,
      },
      scoring_only: { semantic_tags: seed.semanticTags },
    },
  };
}

async function main(mode) {
  if (process.argv.length !== 3 || !["--check", "--write"].includes(mode)) {
    throw new Error("usage: seed.mjs --check | --write");
  }
  const runEspeak = toolsForSeed();
  const tmp = mkdtempSync(join(tmpdir(), "voice-corpus-rebuild-"));
  try {
    mkdirSync(join(tmp, "seeds"));
    const seeds = catalog.map((seed) => buildSeed(seed, tmp, runEspeak));
    const manifest = {
      schema_version: "1.0.0",
      utterances: seeds.map(({ entry }) => entry),
    };
    const filepath = fileURLToPath(new URL("manifest.json", here));
    const formattedManifest = await format(JSON.stringify(manifest, null, 2), {
      ...(await resolveConfig(filepath)),
      filepath,
    });
    const files = new Map([["manifest.json", Buffer.from(formattedManifest)]]);
    for (const { wav, pcmu, entry } of seeds) {
      files.set(entry.original.location, wav);
      files.set(entry.transcoded.location, pcmu);
    }
    for (const [name, bytes] of files) writeFileSync(join(tmp, name), bytes);
    await validateCorpus(manifest, { assetRoot: tmp });

    for (const [name, bytes] of files) {
      const destination = new URL(name, here);
      if (mode === "--write") {
        writeFileSync(destination, bytes);
      } else if (!bytes.equals(readFileSync(destination))) {
        throw new Error(`seed_rebuild_mismatch: ${name}`);
      }
    }
    console.log(
      `${seeds.length} reproducible seeds, ${files.size} matching files`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  await main(process.argv[2]);
} catch (error) {
  // The generator accepts repo-authored scripts and keeps tool stderr private.
  console.error(
    error.code ?? (error.status ? "seed_espeak_failed" : error.message),
  );
  process.exitCode = 1;
}
