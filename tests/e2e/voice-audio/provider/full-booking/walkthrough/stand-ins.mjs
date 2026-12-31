// What the container cannot reach: Google's identity service, and a voice for
// the scripted model. Both exist only inside this container.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { startIdentityServer } from "../../../asterisk/isolated/google-identity.mjs";
import {
  encodeWavPcm16,
  ulawToPcm16Le,
} from "../../../sip-to-llm-sim/audio-synth.mjs";
import { callerProcess, createSenseRecognizer, recognize } from "../caller.mjs";
import { answerQuestion, evaluateDualCancelFeeAnswer } from "../policy.mjs";
import { heardText, scriptsFrom } from "./receipt-script.mjs";
import { identityPort, receiptFile, speech, speechFolder } from "./shared.mjs";

const python = "/opt/asr/bin/python";
const folder = new URL("../", import.meta.url).pathname;
mkdirSync(speechFolder, { recursive: true, mode: 0o700 });
// Replay the recorded calls instead of the ideal ones.
const { WALKTHROUGH_RECEIPT: receipt, WALKTHROUGH_TRANSCRIPT: transcript } =
  process.env;
if (receipt) {
  const file = `${folder}receipts/${receipt}.json.gz`;
  const calls = scriptsFrom(JSON.parse(gunzipSync(readFileSync(file))));
  for (const { heard } of calls.flatMap(({ judgments }) => judgments))
    for (const row of heard) row.text = heardText(transcript, row.chars);
  writeFileSync(receiptFile, JSON.stringify(calls));
}
const lines = Object.entries(speech).filter(
  ([, { replay }]) => !replay || existsSync(receiptFile),
);
// Raw mono samples from any audio, or from the caller's codec.
const convert = (args, input) =>
  execFileSync("ffmpeg", ["-loglevel", "error", ...args.split(" "), "-"], {
    input,
    maxBuffer: 4 * 1024 * 1024,
  });
const questions = lines.filter(([, { answer, feeAnswer }]) => answer || feeAnswer);
const synthesizer = callerProcess(python);
const clips = {};
// Only the caller's own synthesizer is understood well enough. The worker drops
// an answer when it cannot rule out an echo of what it has played. That depends
// on the voice that asked. This one is among the least affected, yet the walk's
// refusals were still dropped. See the README.
const asker = 52;
for (const [name, { text }] of questions)
  clips[name] = await synthesizer.ask({
    text,
    speaker: asker,
    speed: 1,
    edges: false,
  });
synthesizer.stop();
const sense = lines.some(([, { feeAnswer }]) => feeAnswer)
  ? createSenseRecognizer(python)
  : null;
if (sense) await sense.warm();
try {
  for (const [
    name,
    { text, answer, feeAnswer, given, scenario, otpAvailable },
  ] of lines) {
    let pcm;
    if (answer || feeAnswer) {
      pcm = convert(
        "-f wav -i - -ac 1 -f s16le -ar 24000",
        encodeWavPcm16(ulawToPcm16Le(Buffer.from(clips[name], "base64"))),
      );
      // The caller must take each question for the one that is meant.
      const ulaw = convert("-f s16le -ar 24000 -ac 1 -i - -ar 8000 -f mulaw", pcm);
      const heard = await recognize(ulaw);
      if (feeAnswer) {
        const senseHeard = await sense.recognize(ulaw);
        if (
          !evaluateDualCancelFeeAnswer(
            { vosk: heard, sense: senseHeard },
            { fee_known: false, fee_minor: null },
          ).fee_answer_verified
        )
          throw Error(
            `The caller did not hear cancel fee answer ${name}: vosk=${heard} | sense=${senseHeard}`,
          );
      } else if (
        answerQuestion(heard, given ?? ["request"], { scenario, otpAvailable }) !==
        answer
      )
        throw Error(`The caller misunderstands ${name}: ${heard}`);
    } else {
      // The caller repeats its answer right after the last of these. In its own
      // voice they would be the echo that the worker has to drop.
      pcm = convert(
        "-i - -ac 1 -ar 24000 -f s16le",
        execFileSync(
          "espeak-ng",
          "-v cmn -s 240 -a 95 --stdin --stdout".split(" "),
          { input: text },
        ),
      );
    }
    writeFileSync(`${speechFolder}/${name}.s16`, pcm);
  }
} finally {
  sense?.close();
}
await startIdentityServer({
  port: identityPort,
  email: process.env.RUNTIME_SA,
});
writeFileSync("/tmp/walkthrough/ready", "");
