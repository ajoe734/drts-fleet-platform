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
import { callerProcess, recognize } from "../caller.mjs";
import { answerQuestion, callerVoices } from "../policy.mjs";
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
const questions = lines.filter(([, { answer }]) => answer);
const synthesizer = callerProcess(python);
const clips = {};
// The other speaker. The worker drops an answer that sounds like what it played.
for (const [name, { text }] of questions)
  clips[name] = await synthesizer.ask({
    text,
    speaker: callerVoices.B,
    speed: 1,
    edges: false,
  });
synthesizer.stop();
for (const [name, { text, answer, given }] of lines) {
  let pcm;
  if (answer) {
    // Only the caller's own synthesizer is understood well enough. Higher than
    // the caller: the worker drops an answer that it cannot tell from anything
    // it has played on this call. At 6800 the pickup question alone made it
    // drop every refusal.
    pcm = convert(
      "-f wav -i - -ac 1 -f s16le -ar 24000 -af asetrate=9600,aresample=24000,atempo=0.83333",
      encodeWavPcm16(ulawToPcm16Le(Buffer.from(clips[name], "base64"))),
    );
    // The caller must take each question for the one that is meant.
    const heard = await recognize(
      convert("-f s16le -ar 24000 -ac 1 -i - -ar 8000 -f mulaw", pcm),
    );
    if (answerQuestion(heard, given ?? ["request"]) !== answer)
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
await startIdentityServer({
  port: identityPort,
  email: process.env.RUNTIME_SA,
});
writeFileSync("/tmp/walkthrough/ready", "");
