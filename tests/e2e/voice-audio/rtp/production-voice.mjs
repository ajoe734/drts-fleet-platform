// Loads the worker's own voice activity, echo and ExternalMedia code without a
// build step, so the isolated peer and the evaluation cannot drift from it.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const sources = [
  "media/audio-codec.ts",
  "media/confirmation-echo-reference.ts",
  "pbx/external-media-protocol.ts",
].map(
  (path) =>
    new URL(`../../../../apps/voice-media-worker/src/${path}`, import.meta.url)
      .href,
);

// The worker compiles with extensionless imports and TypeScript parameter
// properties. Node's resolver and its own type stripping accept neither.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const extensionless =
      specifier === "./audio-codec" && sources.includes(context.parentURL);
    return next(extensionless ? `${specifier}.ts` : specifier, context);
  },
  load(url, context, next) {
    if (!sources.includes(url)) return next(url, context);
    const source = readFileSync(fileURLToPath(url), "utf8");
    return {
      format: "module",
      shortCircuit: true,
      source: stripTypeScriptTypes(source, { mode: "transform" }),
    };
  },
});
const [codec, echo, protocol] = await Promise.all(
  sources.map((url) => import(url)),
);
hooks.deregister();
const { VoiceVadEchoGate, muLawToPcm16 } = codec;
const { ConfirmationEchoReference } = echo;
export const externalMedia = protocol;

// DEFAULT_VAD_RMS_THRESHOLD in the worker's native-voice-route.ts, which does
// not export it.
const SPEECH_RMS_THRESHOLD = 400;

/**
 * Assesses one leg's 20 ms PCMU frames as the worker does, against the audio
 * sent to that leg so far.
 */
export function createSpeechGate() {
  let reference = new ConfirmationEchoReference();
  const gate = new VoiceVadEchoGate({
    speechRmsThreshold: SPEECH_RMS_THRESHOLD,
    isLikelyEcho: (samples) => reference.isLikelyEcho(samples),
  });
  return {
    // The worker keeps one reference per playback.
    startPlayback() {
      reference = new ConfirmationEchoReference();
    },
    recordSent(payload) {
      reference.recordSent(payload);
    },
    assess(payload) {
      const { speechCandidate, likelyEcho, echoChecked } = gate.assessPcm16(
        muLawToPcm16(payload),
      );
      return { speechCandidate, likelyEcho, echoChecked };
    },
  };
}
