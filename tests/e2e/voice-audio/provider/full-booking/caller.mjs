import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  computeUlawRms,
  packetizeUlaw20ms,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";
import {
  MAX_CONFIRMATION_PCM16_BYTES,
  WORKER_PLAYBACK_STATES,
  branchPlaybackStates,
  callerSpeed,
  callerVoices,
  decisiveAnswers,
  formatOtpSpeech,
  maxTakes,
  phrases,
} from "./policy.mjs";
import { SYNTHETIC_REVIEW_CALLER_NUMBER } from "./media.mjs";
import { editDistance, lettersOf } from "./provider-trace.mjs";

const MANDARIN_PHONE_DIGITS = Object.freeze([
  "零",
  "一",
  "二",
  "三",
  "四",
  "五",
  "六",
  "七",
  "八",
  "九",
]);

// Spoken local Taiwan mobile form of SYNTHETIC_REVIEW_CALLER_NUMBER for the
// cross-call OTP verification prompt. Never stored in policy.mjs or receipts.
export function spokenReviewPhone(phone = SYNTHETIC_REVIEW_CALLER_NUMBER) {
  const local = /^\+886(9\d{8})$/.exec(phone)?.[1];
  if (!local) throw Error("invalid_review_phone");
  const digits = `0${local}`;
  const say = (part) =>
    [...part].map((ch) => MANDARIN_PHONE_DIGITS[Number(ch)]).join("");
  return `我的手機號碼是${say(digits.slice(0, 4))}，${say(digits.slice(4, 7))}，${say(digits.slice(7))}，請傳簡訊驗證碼給我。`;
}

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
  pardon: /[沒没][聽听][清清]楚/,
  b02_request: /明天.*(六[點点]半|6[點点]半|6:30).*[計计]程[車车]/,
  b03_request: /(改|換|换).*(九[點点]|9[點点]|9:00)/,
  c01_request:
    /先.*[問问].*取消.*(多少[錢钱]|費用|费用)|取消.*(多少[錢钱]|費用|费用).*先不/,
  phone: /(手[機机]|號[碼码]|号码|簡訊|短信|驗[證证]|验证)/,
};

function phraseFor(branch) {
  return branch === "phone" ? spokenReviewPhone() : phrases[branch];
}
/** `heard` is what Vosk and SenseVoice wrote down. An answer that decides has
 * to be the whole sentence for both. Only the form of its characters may
 * differ. For the others Vosk must find the words that matter. */
export function intelligible(branch, heard) {
  if (
    !Array.isArray(heard) ||
    heard.length !== 2 ||
    !heard.every((text) => typeof text === "string")
  )
    return false;
  if (decisiveAnswers.includes(branch))
    return heard.every(
      (text) => lettersOf(text) === lettersOf(phrases[branch]),
    );
  return (
    Object.hasOwn(keywords, branch) &&
    keywords[branch].test(heard[0].replace(/\s+/gu, ""))
  );
}

const digests = {
  model_sha256:
    "99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f",
  voices_sha256:
    "e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c",
};
const SYNTHESIZER_ID = "sherpa-onnx-kokoro-multi-lang-v1_1";
const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_CLIP_FILE_RE = /^[A-Za-z0-9._-]+\.ulaw$/;
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const DEFAULT_FIXED_CLIPS_DIR = fileURLToPath(
  new URL("./fixed-clips", import.meta.url),
);

export function loadFixedClips(dir = DEFAULT_FIXED_CLIPS_DIR) {
  let rawManifest;
  let manifest;
  try {
    rawManifest = readFileSync(join(dir, "manifest.json"));
    manifest = JSON.parse(rawManifest.toString("utf8"));
  } catch {
    throw Error("fixed_clip_manifest_invalid");
  }
  if (!isPlainObject(manifest)) throw Error("fixed_clip_manifest_invalid");
  const manifestSha256 = sha256Hex(rawManifest);
  if (
    manifest.version !== 1 ||
    manifest.synthesizer !== SYNTHESIZER_ID ||
    manifest.model_sha256 !== digests.model_sha256 ||
    manifest.voices_sha256 !== digests.voices_sha256 ||
    manifest.voice !== "A" ||
    manifest.speaker !== callerVoices.A ||
    !isPlainObject(manifest.clips)
  )
    throw Error("fixed_clip_manifest_mismatch");
  const manifestKeys = Object.keys(manifest.clips).sort();
  const expectedKeys = [...decisiveAnswers].sort();
  if (
    manifestKeys.length !== expectedKeys.length ||
    manifestKeys.some((key, idx) => key !== expectedKeys[idx])
  )
    throw Error("fixed_clip_manifest_branches_mismatch");
  const clips = new Map();
  for (const branch of decisiveAnswers) {
    const entry = manifest.clips[branch];
    const expectedEdges = branchPlaybackStates[branch].includes(
      WORKER_PLAYBACK_STATES.AWAITING_ANSWER,
    );
    if (
      !isPlainObject(entry) ||
      entry.text !== phrases[branch] ||
      entry.voice !== "A" ||
      entry.speaker !== callerVoices.A ||
      entry.speed !== callerSpeed(branch) ||
      entry.edges !== expectedEdges ||
      typeof entry.file !== "string" ||
      !SAFE_CLIP_FILE_RE.test(entry.file) ||
      typeof entry.sha256 !== "string" ||
      !SHA256_RE.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 320 ||
      entry.bytes > 160000 ||
      (entry.model_sha256 !== undefined &&
        entry.model_sha256 !== digests.model_sha256) ||
      (entry.voices_sha256 !== undefined &&
        entry.voices_sha256 !== digests.voices_sha256)
    )
      throw Error("fixed_clip_manifest_mismatch");
    let bytes;
    try {
      bytes = readFileSync(join(dir, entry.file));
    } catch {
      throw Error("fixed_clip_missing");
    }
    if (sha256Hex(bytes) !== entry.sha256)
      throw Error("fixed_clip_digest_mismatch");
    if (
      bytes.length !== entry.bytes ||
      bytes.length < 320 ||
      bytes.length > 160000 ||
      computeUlawRms(bytes) < 0.01
    )
      throw Error("fixed_clip_invalid");
    clips.set(branch, { bytes, sha256: entry.sha256, entry });
  }
  return { manifestSha256, clips };
}
const interpreter = "/opt/asr/bin/python";
const here = (script) =>
  script.startsWith("/")
    ? script
    : fileURLToPath(new URL(script, import.meta.url));

// Use the same codec and unrestricted recognizer as startListening().
export function recognize(bytes, python = interpreter) {
  const listening = startListening(undefined, python);
  listening.write(bytes);
  return listening.finish(60_000);
}

// Vosk needs up to a second of CPU for each second of speech. Hearing a turn
// while it is played leaves only its last words to do when it ends. Otherwise
// a long question takes so long that the worker's own reminder of a silent
// line (8 s) comes first, and the caller has to start over with more audio.
export function startListening(signal, python = interpreter) {
  const child = spawn(python, [here("listen.py")], {
    stdio: ["pipe", "pipe", "ignore", "ignore"],
    signal,
  });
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
    async finish(limitMs = 12_000) {
      const late = setTimeout(() => child.kill("SIGKILL"), limitMs);
      child.stdin.end();
      return ended.finally(() => clearTimeout(late));
    },
    stop: () => child.kill("SIGKILL"),
  };
}

// One process answers every request, because loading its models takes longer
// than a sentence. A request that fails or takes too long ends it.
function lineProcess(
  python,
  script,
  args = [],
  limitMs = 120_000,
  signal = null,
) {
  const child = spawn(python, [here(script), ...args], {
    stdio: ["pipe", "pipe", "ignore", "ignore"],
  });
  let closed = false;
  const onAbort = () => child.kill("SIGKILL");
  if (signal) {
    if (signal.aborted) child.kill("SIGKILL");
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  child.once("close", () => {
    closed = true;
    if (signal) signal.removeEventListener("abort", onAbort);
  });
  child.on("error", () => {
    closed = true;
  });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  return {
    async ask(request, requestLimitMs = limitMs) {
      const late = setTimeout(() => child.kill("SIGKILL"), requestLimitMs);
      try {
        if (closed || signal?.aborted) throw Error();
        child.stdin.write(JSON.stringify(request) + "\n");
        const { value, done } = await lines.next();
        if (done) throw Error();
        return JSON.parse(value);
      } catch {
        child.kill("SIGKILL");
        throw Error(script === "caller.py" ? "synthesis" : "recognition");
      } finally {
        clearTimeout(late);
      }
    },
    stop: () => {
      closed = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
    },
  };
}

export const callerProcess = (python = interpreter, signal = null) =>
  lineProcess(python, "caller.py", Object.values(digests), 120_000, signal);

// Persistent SenseVoiceSmall-only recognizer for C01 cancel-fee preview.
// Model loads once before the call via warm(); any exit/error/timeout fails
// closed with Error("recognition") without silently restarting mid-call.
export function createSenseRecognizer(
  python = interpreter,
  {
    script = "sense.py",
    args = [],
    limitMs = 12_000,
    warmLimitMs = 60_000,
    signal = null,
  } = {},
) {
  let proc;
  let readyPromise;
  let failed = false;
  const ensureStarted = () => {
    if (failed) throw Error("recognition");
    if (!proc) proc = lineProcess(python, script, args, limitMs, signal);
    return proc;
  };
  const warm = () => {
    if (readyPromise) return readyPromise;
    let active;
    try {
      active = ensureStarted();
    } catch (error) {
      return Promise.reject(error);
    }
    readyPromise = (async () => {
      const reply = await active.ask({ ready: true }, warmLimitMs);
      if (reply !== "ready") {
        failed = true;
        active.stop();
        throw Error("recognition");
      }
    })().catch((error) => {
      failed = true;
      active.stop();
      throw error?.message === "recognition" ? error : Error("recognition");
    });
    return readyPromise;
  };
  return {
    warm,
    async recognize(ulawBytes, callLimitMs = limitMs) {
      if (failed || !readyPromise) throw Error("recognition");
      await readyPromise;
      if (failed || !proc) throw Error("recognition");
      const pcm = Buffer.from(ulawToPcm16Le(ulawBytes)).toString("base64");
      try {
        const text = await proc.ask({ pcm, rate: 8000 }, callLimitMs);
        if (typeof text !== "string") throw Error("recognition");
        return text.trim();
      } catch (error) {
        failed = true;
        proc.stop();
        throw error?.message === "recognition" ? error : Error("recognition");
      }
    },
    close() {
      proc?.stop();
      proc = undefined;
      readyPromise = undefined;
      failed = false;
    },
  };
}

function recognizerDistances(expectedLetters, heard) {
  const vosk =
    Array.isArray(heard) && typeof heard[0] === "string"
      ? editDistance(lettersOf(heard[0]), expectedLetters)
      : null;
  const sense =
    Array.isArray(heard) && typeof heard[1] === "string"
      ? editDistance(lettersOf(heard[1]), expectedLetters)
      : null;
  return { vosk, sense };
}

function combineEdits(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/** `plan` lists the sentences each voice has to say. `cut` returns the bytes
 * the worker would send while awaiting a confirmation answer, or null when it
 * takes none. Verification path is chosen strictly by the worker playback state
 * (`main_dialogue` vs `awaiting_answer`), never by branch name. Resolves to the
 * frames of each clear take and the digest of its confirmation cut, by voice. */
export async function checkClips(
  summary,
  plan,
  { say, hear, cut, playbackStatesFor, fixedClipsDir = DEFAULT_FIXED_CLIPS_DIR },
) {
  const usesFixedClip = (voice, branch) =>
    voice === "A" && decisiveAnswers.includes(branch);
  const needsFixedClips = Object.entries(plan).some(([voice, branches]) =>
    branches.some((branch) => usesFixedClip(voice, branch)),
  );
  const fixed = needsFixedClips ? loadFixedClips(fixedClipsDir) : null;
  const clips = {};
  summary.caller = {
    synthesizer: SYNTHESIZER_ID,
    ...digests,
    ...(fixed ? { fixed_clips_manifest_sha256: fixed.manifestSha256 } : {}),
    recognizers: ["vosk-small-cn-0.22", "sense-voice-small-int8-2024-07-17"],
    voices: Object.fromEntries(
      Object.entries(plan).map(([voice, branches]) => [
        voice,
        {
          speaker: callerVoices[voice],
          checks: Object.fromEntries(branches.map((name) => [name, false])),
          takes: {},
          diagnostics: {},
        },
      ]),
    ),
  };
  let clear = true;
  for (const [voice, branches] of Object.entries(plan)) {
    const { speaker, checks, takes, diagnostics } =
      summary.caller.voices[voice];
    clips[voice] = new Map();
    for (const branch of branches) {
      diagnostics[branch] = [];
      const states =
        typeof playbackStatesFor === "function"
          ? playbackStatesFor(branch)
          : branchPlaybackStates[branch];
      if (
        !Array.isArray(states) ||
        states.length === 0 ||
        !states.every(
          (s) =>
            s === WORKER_PLAYBACK_STATES.MAIN_DIALOGUE ||
            s === WORKER_PLAYBACK_STATES.AWAITING_ANSWER,
        )
      )
        throw Error("invalid_playback_state");
      const needsCut = states.includes(WORKER_PLAYBACK_STATES.AWAITING_ANSWER);
      const needsMain = states.includes(WORKER_PLAYBACK_STATES.MAIN_DIALOGUE);
      const text = phraseFor(branch);
      const expectedLetters = lettersOf(text);
      const fixedEntry = usesFixedClip(voice, branch)
        ? fixed.clips.get(branch)
        : null;
      const fixedFrames = fixedEntry
        ? packetizeUlaw20ms(fixedEntry.bytes)
        : null;
      for (takes[branch] = 0; !checks[branch] && takes[branch] < maxTakes; ) {
        takes[branch]++;
        let frames;
        if (fixedFrames) {
          // Fixed decisive clips never fall back to live synthesis.
          // maxTakes only re-runs cutting and dual-ASR on the same bytes.
          frames = fixedFrames;
        } else {
          summary.stage = "synthesis";
          const said = {
            text,
            speaker,
            speed: callerSpeed(branch),
            edges: needsCut,
          };
          const bytes = Buffer.from(await say(said), "base64");
          if (
            bytes.length < 320 ||
            bytes.length > 160000 ||
            computeUlawRms(bytes) < 0.01
          )
            throw Error("synthesis");
          frames = packetizeUlaw20ms(bytes);
        }
        summary.stage = "caller_check";
        // Test the actual padded PCMU frames that will go on the wire, then
        // reuse them unchanged. No grammar or expected text to ASR.
        let passed = true;
        let sentSha256 = null;
        let cutBytes = 0;
        let cutVoskEd = null;
        let cutSenseEd = null;
        let mainVoskEd = null;
        let mainSenseEd = null;
        if (needsCut) {
          const sent = await cut(frames, text);
          cutBytes = sent ? sent.length : 0;
          if (
            !sent ||
            !(sent.length > 0 && sent.length < MAX_CONFIRMATION_PCM16_BYTES)
          ) {
            passed = false;
          } else {
            const heard = await hear({
              pcm: Buffer.from(sent).toString("base64"),
              rate: 16000,
            });
            ({ vosk: cutVoskEd, sense: cutSenseEd } = recognizerDistances(
              expectedLetters,
              heard,
            ));
            passed = intelligible(branch, heard);
            if (passed) sentSha256 = sha256Hex(sent);
          }
        }
        if (passed && needsMain) {
          const mainPcm = ulawToPcm16Le(Buffer.concat(frames));
          if (!(mainPcm.length > 0)) {
            passed = false;
          } else {
            const heard = await hear({
              pcm: Buffer.from(mainPcm).toString("base64"),
              rate: 8000,
            });
            ({ vosk: mainVoskEd, sense: mainSenseEd } = recognizerDistances(
              expectedLetters,
              heard,
            ));
            passed = intelligible(branch, heard);
          }
        }
        const entry =
          needsCut && needsMain
            ? {
                take: takes[branch],
                cut_bytes: cutBytes,
                vosk_ed: combineEdits(cutVoskEd, mainVoskEd),
                sense_ed: combineEdits(cutSenseEd, mainSenseEd),
                cut_vosk_ed: cutVoskEd,
                cut_sense_ed: cutSenseEd,
                main_vosk_ed: mainVoskEd,
                main_sense_ed: mainSenseEd,
              }
            : {
                take: takes[branch],
                cut_bytes: cutBytes,
                vosk_ed: needsCut ? cutVoskEd : mainVoskEd,
                sense_ed: needsCut ? cutSenseEd : mainSenseEd,
              };
        diagnostics[branch].push(entry);
        checks[branch] = passed;
        if (passed)
          clips[voice].set(branch, {
            frames,
            sentSha256,
            wireSha256: sha256Hex(Buffer.concat(frames)),
          });
      }
      clear &&= checks[branch];
    }
  }
  if (!clear) throw Error("caller_check");
  return clips;
}

const DIGIT_CHARS = Object.freeze({
  0: "零0〇",
  1: "一1壹",
  2: "二2兩两",
  3: "三3",
  4: "四4",
  5: "五5",
  6: "六6",
  7: "七7",
  8: "八8",
  9: "九9",
});

function otpDigitsHeard(text, code) {
  const normalized = text.replace(/\s+/gu, "");
  let cursor = 0;
  for (const ch of code) {
    const allowed = DIGIT_CHARS[ch];
    if (!allowed) return false;
    let found = -1;
    for (let i = cursor; i < normalized.length; i++) {
      if (allowed.includes(normalized[i])) {
        found = i;
        break;
      }
    }
    if (found < 0) return false;
    cursor = found + 1;
  }
  return true;
}

// Synthesize a 6-digit OTP dynamically with Kokoro speaker A and verify
// SenseVoice hears all 6 digits in order (Vosk small-cn conflates 九/有/角 and
// 一七/一期 on isolated digits). Never logs or persists the OTP code.
export async function synthesizeOtpClip(code, { say, hear }) {
  const text = formatOtpSpeech(code);
  for (let take = 0; take < maxTakes; take++) {
    const bytes = Buffer.from(
      await say({ text, speaker: callerVoices.A, speed: 0.85, edges: true }),
      "base64",
    );
    if (
      bytes.length < 320 ||
      bytes.length > 160000 ||
      computeUlawRms(bytes) < 0.01
    )
      continue;
    const frames = packetizeUlaw20ms(bytes);
    const pcm = Buffer.from(ulawToPcm16Le(Buffer.concat(frames))).toString(
      "base64",
    );
    const heard = await hear({ pcm, rate: 8000, only: "sense" });
    if (
      Array.isArray(heard) &&
      typeof heard[1] === "string" &&
      otpDigitsHeard(heard[1], code)
    )
      return frames;
  }
  throw Error("otp_synthesis");
}

export function createOtpSynthesizer(python = interpreter) {
  let caller;
  let clarity;
  const cache = new Map();
  const warm = () => {
    caller ??= callerProcess(python);
    clarity ??= lineProcess(python, "clarity.py");
  };
  return {
    warm,
    synthesize(code) {
      if (cache.has(code)) return cache.get(code);
      warm();
      const pending = synthesizeOtpClip(code, {
        say: caller.ask,
        hear: clarity.ask,
      }).catch((error) => {
        cache.delete(code);
        throw error;
      });
      cache.set(code, pending);
      return pending;
    },
    close() {
      cache.clear();
      caller?.stop();
      clarity?.stop();
      caller = undefined;
      clarity = undefined;
    },
  };
}

export async function corpus(
  summary,
  plan,
  cut,
  python = interpreter,
  signal = null,
  { fixedClipsDir = DEFAULT_FIXED_CLIPS_DIR } = {},
) {
  const caller = callerProcess(python, signal);
  const clarity = lineProcess(python, "clarity.py", [], 120_000, signal);
  try {
    return await checkClips(summary, plan, {
      say: caller.ask,
      hear: clarity.ask,
      cut,
      fixedClipsDir,
    });
  } finally {
    caller.stop();
    clarity.stop();
  }
}
