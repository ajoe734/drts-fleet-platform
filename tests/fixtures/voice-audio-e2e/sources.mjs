import { readFileSync } from "node:fs";
import { SYNTHETIC_UTTERANCES } from "../../../tools/voice-d2-live-provider/synthetic-audio.mjs";

const { cases } = JSON.parse(
  readFileSync(
    new URL("../voice-customer-service/cases-86.json", import.meta.url),
    "utf8",
  ),
);

export const audioTurns = new Map(
  cases.map(({ case_id, reproducible_inputs }) => [
    case_id,
    new Map(
      reproducible_inputs.turns_or_steps
        .filter(
          ({ modality, source_utterance_ref }) =>
            modality.startsWith("audio_") && source_utterance_ref,
        )
        .map((turn) => [turn.source_utterance_ref, turn]),
    ),
  ]),
);

// Reviewed input/output pairs for the exact eSpeak command and version pinned
// by manifest.schema.json. Never derive these from the manifest or assetRoot.
export const ttsSeeds = Object.freeze(
  [
    {
      name: "l01-booking-correction",
      caseId: "VA-L01",
      turnId: "utt_l01_01",
      source: "cases_86",
      inputSha256:
        "312e253f60dea0cbf39faaf9129d0757973f2a9a5a20f6db0675d5c6f3a9f530",
      wavSha256:
        "1e8f2a87c4e769a969367adc7fb5e8bac251f15e092638c7d334c3b2c2bc9f35",
      pcmuSha256:
        "215cb6f6964772b1853bd670422f11a2c689bebfdd301f13fb26c8e4d77d09db",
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
      inputSha256:
        "61164fb671929b61ac5df2586e3b6d5a4f6bc5f34ac52d71bb5cdf3af2cd3007",
      wavSha256:
        "2ccdc72a79f9de6c5c0a0b0fc61897731c2aea7ef6500a13e9fd5e9484a31214",
      pcmuSha256:
        "a20c707d5568070f111882a30c1ad4a7a9b5b2d35dc8584a78a9504cac1d5ffe",
      semanticTags: ["progress_inquiry"],
    },
  ].map(Object.freeze),
);

const noiseRecipe = Object.freeze({
  state: 96703703,
  frames: 3200,
  sampleRate: 8000,
  amplitude: 1024,
});

export function proceduralNoiseWav() {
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

export function synthesisInput(source, caseId, turnId) {
  switch (source) {
    case "cases_86":
      return audioTurns.get(caseId)?.get(turnId)?.content_or_event;
    case "voice_d2_live_provider_3752":
      if (caseId === "VA-R05" && turnId === "utt_r05_01") {
        return SYNTHETIC_UTTERANCES[caseId].barge_in_text;
      }
      return undefined;
    case "procedural_noise": {
      const { state, frames, sampleRate, amplitude } = noiseRecipe;
      return `xorshift32:${state}:${frames}:${sampleRate}:${amplitude}`;
    }
  }
}
