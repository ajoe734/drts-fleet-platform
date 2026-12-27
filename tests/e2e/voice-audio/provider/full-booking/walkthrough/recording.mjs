// Why the Worker keeps or refuses a finished recording. Its own warning says
// only that the closure was not stored.
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { recordingFile } from "./shared.mjs";

const load = (name) =>
  createRequire(import.meta.url)(
    "../../../../../../apps/voice-media-worker/dist/recording/" + name,
  );
const note = (entry) =>
  appendFileSync(
    recordingFile,
    JSON.stringify({ at: Date.now(), ...entry }) + "\n",
  );

export function observeRecording() {
  for (const [step, { prototype }] of [
    ["segment", load("sealed-recorder.js").SealedRecorder],
    ["manifest", load("final-manifest.js").FinalRecordingManifests],
  ]) {
    const seal = prototype.seal;
    prototype.seal = async function (...args) {
      const { utcEnd, channel } = args[1] ?? {};
      try {
        const stored = await seal.apply(this, args);
        note({ step, channel, utcEnd, durableAt: stored.durableAt });
        return stored;
      } catch (error) {
        note({ step, channel, utcEnd, refused: error.message });
        throw error;
      }
    };
  }
}
