import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  computeUlawRms,
  packetizeUlaw20ms,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";
import { phrases } from "./policy.mjs";

// Match unrestricted Vosk results after companding, never a supplied grammar.
// Identifiers in the receipt are fixed script branches, not recognized text.
const keywords = {
  request: /叫.*[計计]程[車车]/,
  pickup: /中山路/,
  dropoff: /中央路/,
  route: /中山路.*中央路/,
  party: /一位.*行李/,
  timing: /[現现]在.*出[發发]|出[發发].*[馬马]上/,
  contact: /[來来][電电].*[聯联][絡络]/,
  repeat: /完整.*[資资]料/,
  affirm: /[沒没][錯错]/,
  confirm: /照[這这][樣样]/,
  agree: /同意.*[沒没][問问][題题]/,
  reject: /不要|不用/,
  pardon: /[沒没][聽听][清清]楚/,
};
export function intelligible(branch, value) {
  return (
    Object.hasOwn(keywords, branch) &&
    typeof value === "string" &&
    keywords[branch].test(value.replace(/\s+/gu, ""))
  );
}

const modelSha =
  "bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d";
const interpreter = "/opt/asr/bin/python";

function audioPipe(python, script, args, input, timeout, signal) {
  return new Promise((resolve, reject) => {
    const fail = () =>
      reject(Error(script === "listen.py" ? "recognition" : "synthesis"));
    const child = execFile(
      python,
      [fileURLToPath(new URL(script, import.meta.url)), ...args],
      { timeout, signal, maxBuffer: 3 * 1024 * 1024 },
      (error, stdout) => (error ? fail() : resolve(stdout.trim())),
    );
    child.stdin.on("error", fail);
    child.stdin.end(input);
  });
}

// Use the same codec and unrestricted recognizer on both sides of the call.
export function recognize(bytes, signal, python = interpreter) {
  return audioPipe(
    python,
    "listen.py",
    [],
    ulawToPcm16Le(bytes),
    signal ? 12000 : 60000,
    signal,
  );
}

// Vosk needs up to a second of CPU for each second of speech. Hearing a turn
// while it is played leaves only its last words to do when it ends. Otherwise
// a long question takes so long that the worker's own reminder of a silent
// line (8 s) comes first, and the caller has to start over with more audio.
export function startListening(signal, python = interpreter) {
  const child = spawn(
    python,
    [fileURLToPath(new URL("listen.py", import.meta.url))],
    { stdio: ["pipe", "pipe", "ignore"], signal },
  );
  let text = "";
  child.stdout.setEncoding("utf8").on("data", (part) => (text += part));
  // The error is reported by finish(). Writing to a dead process is not one.
  child.stdin.on("error", () => {});
  const ended = new Promise((resolve, reject) => {
    child.once("error", () => reject(Error("recognition")));
    child.once("close", (code) =>
      code === 0 ? resolve(text.trim()) : reject(Error("recognition")),
    );
  });
  ended.catch(() => {});
  return {
    write: (ulaw) => child.stdin.write(ulawToPcm16Le(ulaw)),
    async finish() {
      const late = setTimeout(() => child.kill("SIGKILL"), 12_000);
      child.stdin.end();
      return ended.finally(() => clearTimeout(late));
    },
    stop: () => child.kill("SIGKILL"),
  };
}

export async function checkClips(summary, synthesize, listen, texts = phrases) {
  const clips = new Map();
  const branches = Object.keys(texts);
  const checks = Object.fromEntries(branches.map((name) => [name, false]));
  summary.caller = {
    synthesizer: "sherpa-onnx-melo-tts-zh_en",
    model_sha256: modelSha,
    checks,
  };
  const audio = await synthesize(texts);
  summary.stage = "caller_check";
  for (const branch of branches) {
    const bytes = Buffer.from(audio[branch], "base64");
    if (
      bytes.length < 320 ||
      bytes.length > 160000 ||
      computeUlawRms(bytes) < 0.01
    )
      throw Error("synthesis");
    const frames = packetizeUlaw20ms(bytes);
    // Test the actual padded PCMU frames that will go on the wire, then
    // reuse them unchanged for both calls. No grammar or expected text to ASR.
    checks[branch] = intelligible(branch, await listen(Buffer.concat(frames)));
    clips.set(branch, frames);
  }
  if (!Object.values(checks).every(Boolean)) throw Error("caller_check");
  return clips;
}

export async function corpus(summary, texts, python = interpreter) {
  return checkClips(
    summary,
    async (texts) =>
      JSON.parse(
        await audioPipe(
          python,
          "caller.py",
          [modelSha],
          JSON.stringify(texts),
          180000,
        ),
      ),
    (bytes) => recognize(bytes, undefined, python),
    texts,
  );
}
