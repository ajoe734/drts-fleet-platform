// What the container cannot reach: Google's identity service, and a voice for
// the scripted model. Both exist only inside this container.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { startIdentityServer } from "../../../asterisk/isolated/google-identity.mjs";
import {
  encodeWavPcm16,
  ulawToPcm16Le,
} from "../../../sip-to-llm-sim/audio-synth.mjs";
import { recognize } from "../caller.mjs";
import { answerQuestion } from "../policy.mjs";
import { identityPort, speech, speechFolder } from "./shared.mjs";

const python = "/opt/asr/bin/python";
const folder = new URL("../", import.meta.url).pathname;
const model =
  "bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d";

mkdirSync(speechFolder, { recursive: true, mode: 0o700 });
const texts = Object.fromEntries(
  Object.entries(speech).map(([name, { text }]) => [name, text]),
);
const clips = JSON.parse(
  execFileSync(python, [folder + "caller.py", model], {
    input: JSON.stringify(texts),
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  }),
);
for (const [name, { answer }] of Object.entries(speech)) {
  const said = Buffer.from(clips[name], "base64");
  // Lower than the caller, whose synthesizer this is. The worker takes an
  // answer in the voice it has just played for an echo.
  const pcm = execFileSync(
    "ffmpeg",
    [
      ..."-loglevel error -f wav -i - -ac 1 -f s16le -ar 24000 -af".split(" "),
      "asetrate=6800,aresample=24000,atempo=1.17647",
      "-",
    ],
    { input: encodeWavPcm16(ulawToPcm16Le(said)), maxBuffer: 4 * 1024 * 1024 },
  );
  writeFileSync(`${speechFolder}/${name}.s16`, pcm);
  // The caller must take each question for the one that is meant.
  if (answer) {
    const ulaw = execFileSync(
      "ffmpeg",
      "-loglevel error -f s16le -ar 24000 -ac 1 -i - -ar 8000 -f mulaw -".split(
        " ",
      ),
      { input: pcm, maxBuffer: 4 * 1024 * 1024 },
    );
    const heard = await recognize(ulaw);
    if (answerQuestion(heard, ["request"]) !== answer)
      throw Error(`The caller misunderstands ${name}: ${heard}`);
  }
}
await startIdentityServer({
  port: identityPort,
  email: process.env.RUNTIME_SA,
});
writeFileSync("/tmp/walkthrough/ready", "");
