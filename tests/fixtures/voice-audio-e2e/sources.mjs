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

export const noiseRecipe = Object.freeze({
  state: 96703703,
  frames: 3200,
  sampleRate: 8000,
  amplitude: 1024,
});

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
