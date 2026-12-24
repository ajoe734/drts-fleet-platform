import { PRICED_JOB_REGION, pricingSha256 } from "../preflight.mjs";
import { CONSERVATIVE_PRICING_SCHEDULE as rates } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";

// This task's own provider+Geo spend cap (user-approved 2026-12-22, raised
// from US$5 to US$8). Deliberately independent of the shared
// MAX_DISPATCH_BUDGET_USD in budget-and-privacy.mjs, which other harnesses
// still rely on at US$5 — do not use that constant here.
export const TASK_MAX_BUDGET_USD = 8.0;

export const profile = Object.freeze({
  project: "drts-dev-devcc-20260825",
  provider: "gemini_live",
  model: "gemini-live-2.5-flash-native-audio",
  region: "us-central1",
  protocol: "v1beta1",
  media_path: "ari_loopback",
  pricingSha256,
});
// The transcription probe alone may also ask this model (Supervisor,
// 2026-12-24). It is the one whose language table lists Mandarin.
export const newerModel = "gemini-3.8-live";
// What the worker needs to reach exactly this model. The transcription probe
// builds its session from the same settings.
export const nativeVoiceEnvironment = Object.freeze({
  VOICE_NATIVE_ROUTE_ENABLED: "true",
  VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
  VOICE_NATIVE_PROVIDER: profile.provider,
  VOICE_NATIVE_GEMINI_PROJECT: profile.project,
  VOICE_NATIVE_GEMINI_LOCATION: profile.region,
  VOICE_NATIVE_GEMINI_MODEL_ID: profile.model,
  VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
});
// The committed choice of what a push runs. "transcription_probe" only asks
// isolated judgments what they heard: no call, no booking, no database read,
// and never a passed receipt. "full_booking" places both calls below.
export const runMode = "transcription_probe";
export const cases = Object.freeze(["B01", "B01-reject"]);
export const maxCallMs = 235_000;
export const maxTurns = 10;
// The system asks again when it could not judge an answer. The caller then
// repeats the same answer, at most this often in one call.
export const maxRepeatedAnswers = 2;
// One socket carries the dialogue. Each answer opens one isolated judgment.
export const maxConnections = 2 + maxRepeatedAnswers;
// While the recording notice waits for its key, the worker also listens for a
// spoken consent on one connection of its own, and closes it with the key.
export const maxConsentConnections = 1;

// Leave room for both calls and delayed usage. This is a gate on a new
// attempt, never a charge against the next attempt.
export const callLimitMicros = 750_000;
export const stopMicros = callLimitMicros * 0.8;
export function authorizeBudget(number, attempt, prior) {
  const spent = Number(prior);
  if (
    !/^[1-9]\d*$/.test(String(number)) ||
    !Number.isSafeInteger(Number(number)) ||
    String(attempt) !== "1" ||
    !/^(0|[1-9]\d*)$/.test(String(prior)) ||
    !Number.isSafeInteger(spent) ||
    profile.region !== PRICED_JOB_REGION ||
    spent + cases.length * callLimitMicros > TASK_MAX_BUDGET_USD * 1e6 - 500_000
  )
    throw Error("budget_exhausted");
  return spent;
}

// USD per million tokens of audio, the dearest kind both ways. For the newer
// model: https://cloud.google.com/vertex-ai/generative-ai/pricing, "Gemini 3.8
// Live API", non-global, read 2026-12-24. Its text costs 0.75 in and 4.50 out,
// and transcriptions count as text output.
export const liveRates = Object.freeze({
  [profile.model]: Object.freeze({
    input: rates.gemini_live_audio_input_usd_per_million_tokens,
    output: rates.gemini_live_audio_output_usd_per_million_tokens,
  }),
  [newerModel]: Object.freeze({ input: 3, output: 12 }),
});

// Vertex can report responseTokenCount or candidatesTokenCount. Count
// repeated prompt context every time and price all modalities as audio.
// Charge unattributed tokens at the more expensive output rate.
export function usageSample(metadata, model = profile.model) {
  if (!Object.hasOwn(liveRates, model)) throw Error("pricing_invalid");
  const { promptTokenCount: input, totalTokenCount: total } = metadata;
  const output =
    metadata.responseTokenCount ??
    metadata.candidatesTokenCount ??
    total - input;
  if (
    ![input, output, total].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    total < 1 ||
    input + output > total
  )
    throw Error("usage_invalid");
  const rate = liveRates[model];
  const micros = Math.ceil(input * rate.input + (total - input) * rate.output);
  if (!Number.isSafeInteger(micros) || micros <= 0)
    throw Error("pricing_invalid");
  return { input, output, total, micros };
}

// A judgment can end before Vertex reports its usage, for example when the
// worker's own 10 s deadline closes it. Charge that socket an upper bound.
// Its input is at most 8 s of audio (32 tokens/s) plus the fixed instructions,
// one tool and a summary of at most 500 characters, well under 4,000 tokens.
// Its output is at most 10 s of audio, 320 tokens. At the audio rates above
// that is below 16,000 micros. Run 26 measured 804.
// The newer model has the same two rates and counts 25 tokens per second of
// audio, so the bound holds for it too.
export const unmeteredJudgmentMicros = 20_000;

// The consent connection gets its instructions and tools, but no audio, so the
// provider has no turn to report. The first turns of runs 15 to 27 counted at
// most 860 tokens of instructions, 2,600 micros. Charge the same bound.
export const unmeteredConsentMicros = 20_000;

// Reprice measured tokens for both the live receipt and the history gate.
// Empty usage is conclusive only when no provider socket was opened. The
// dialogue has no such bound, so a dialogue without usage stays unverified.
export function callCost({
  connections,
  usage,
  geo_micros,
  diagnostics,
  consent,
}) {
  if (
    !Number.isInteger(connections) ||
    connections < 0 ||
    connections > maxConnections ||
    !Array.isArray(usage) ||
    !Number.isSafeInteger(geo_micros) ||
    geo_micros < 0
  )
    throw Error("budget_unverified");
  const sockets = new Set();
  let provider = 0;
  for (const { socket, input, output, total, micros } of usage) {
    if (
      !Number.isInteger(socket) ||
      socket < 1 ||
      socket > connections ||
      usageSample({
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: total,
      }).micros !== micros
    )
      throw Error("budget_unverified");
    sockets.add(socket);
    provider += micros;
  }
  for (const { socket } of diagnostics?.judgments ?? []) {
    if (!Number.isInteger(socket) || socket < 2 || socket > connections)
      throw Error("budget_unverified");
    if (sockets.has(socket)) continue;
    sockets.add(socket);
    provider += unmeteredJudgmentMicros;
  }
  if (consent) {
    const { connections: opened, usage: samples } = consent;
    if (
      !Number.isInteger(opened) ||
      opened < 0 ||
      opened > maxConsentConnections ||
      !Array.isArray(samples) ||
      (samples.length > 0 && opened === 0)
    )
      throw Error("budget_unverified");
    for (const { input, output, total, micros } of samples)
      if (
        usageSample({
          promptTokenCount: input,
          responseTokenCount: output,
          totalTokenCount: total,
        }).micros !== micros
      )
        throw Error("budget_unverified");
      else provider += micros;
    if (!samples.length) provider += opened * unmeteredConsentMicros;
  }
  const cost = provider + geo_micros;
  if (sockets.size !== connections || !Number.isSafeInteger(cost))
    throw Error("budget_unverified");
  return { usage_upper_micros: provider, cost_micros: cost };
}

// The probe's own limits (Supervisor, 2026-12-24). It stops before a judgment
// that could take it past its cost limit. One summary and its answer took 19 s
// in run 30, so a group can lose one judgment to its limit and still ask the
// other two. All eight groups at their limit take 720 s. `endMs` counts from
// the start of the process, so slow speech synthesis cannot push the probe past
// the job's 900 s either. That would lose the receipt, the proof of the cost.
export const probeLimits = Object.freeze({
  judgments: 3,
  judgmentMs: 45_000,
  groupMs: 90_000,
  endMs: 840_000,
  micros: 100_000,
});

// Charge every connection the probe opened. One that reported no usage, or
// reported something unreadable, costs the same upper bound as in a call.
// Runs 29 and 30 name no model. Both asked only the call's own.
export function judgmentMicros({
  connected,
  unreadable,
  usage,
  model = profile.model,
}) {
  if (
    typeof connected !== "boolean" ||
    typeof unreadable !== "boolean" ||
    !Array.isArray(usage) ||
    !Object.hasOwn(liveRates, model) ||
    (!connected && (usage.length > 0 || unreadable))
  )
    throw Error("budget_unverified");
  let measured = 0;
  for (const { input, output, total, micros } of usage) {
    const sample = usageSample(
      {
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: total,
      },
      model,
    );
    if (sample.micros !== micros) throw Error("budget_unverified");
    measured += micros;
  }
  const bounded = connected && (unreadable || !usage.length);
  return measured + (bounded ? unmeteredJudgmentMicros : 0);
}

export function probeCost(probe) {
  // A receipt is priced by the groups its own run had, all in their order.
  const plan =
    Array.isArray(probe?.groups) &&
    [probeGroups, ...earlierProbeGroups].find((groups) =>
      probe.groups.every(
        ({ group, model }, i) =>
          group === groups[i]?.group && model === groups[i].model,
      ),
    );
  if (!plan) throw Error("budget_unverified");
  let cost = 0;
  for (const { model, judgments } of probe.groups) {
    if (!Array.isArray(judgments) || judgments.length > probeLimits.judgments)
      throw Error("budget_unverified");
    for (const judgment of judgments) {
      if (judgment.model !== model) throw Error("budget_unverified");
      cost += judgmentMicros(judgment);
    }
  }
  return cost;
}

export const phrases = Object.freeze({
  request: "你好，我現在要叫一台一般計程車，一個人搭。",
  pickup: "上車地點是桃園市中壢區中山路一百號。",
  dropoff: "我要去桃園市中壢區中央路二十號。",
  route: "從中壢區中山路一百號上車，到中壢區中央路二十號下車。",
  party: "只有我一位，沒有行李，普通計程車就好。",
  timing: "現在出發，馬上叫車。",
  contact: "我自己搭車，請用這通來電聯絡我。",
  repeat: "請先完整覆誦這次叫車資料給我聽。",
  affirm: "對，沒錯",
  confirm: "好，照這樣",
  reject: "不要，先不用",
  pardon: "不好意思，我剛剛沒聽清楚，麻煩您再說一次。",
});

// Two speakers of the caller's synthesizer: a man (zm_080) and a woman (zf_079).
// Of its 100 Chinese voices they were the two whose answers four local
// recognizers wrote down whole each time, after the worker's own cut. A places
// the calls. See the README.
export const callerVoices = Object.freeze({ A: 93, B: 46 });
// The synthesizer never says a sentence twice alike, so an unclear one is said
// again. The first clear take is used, at most this many are made.
export const maxTakes = 3;
// The answers a decision rests on. They have to be heard whole.
export const decisiveAnswers = Object.freeze(["confirm", "reject", "affirm"]);
// Vosk writes 中央六 for 中央路 when Kokoro speaks at its normal speed, whoever
// speaks. Slower, it hears every address. The short answers stay as they were
// checked and asked in run 32.
export const callerSpeed = (branch) =>
  decisiveAnswers.includes(branch) ? 1 : 0.8;
// What each speaker says in a probe. The calls need every sentence from A.
export const probeSpeech = Object.freeze({
  A: decisiveAnswers,
  B: Object.freeze(["confirm", "reject"]),
});

// Vertex documents `languageCodes` as hints for the input transcription. The
// only Chinese code in its Live API language table is "cmn", listed for the
// newer model alone, but run 30 showed that the call's own model takes it too.
// The first four groups ask exactly as a call does today.
export const probeGroups = Object.freeze(
  [
    ["voice_a_consent", profile.model, [], "A", "confirm"],
    ["voice_a_refusal", profile.model, [], "A", "reject"],
    ["voice_b_consent", profile.model, [], "B", "confirm"],
    ["voice_b_refusal", profile.model, [], "B", "reject"],
    ["hint_consent", profile.model, ["cmn"], "A", "confirm"],
    ["hint_refusal", profile.model, ["cmn"], "A", "reject"],
    ["newer_consent", newerModel, ["cmn"], "A", "confirm"],
    ["newer_refusal", newerModel, ["cmn"], "A", "reject"],
  ].map(([group, model, languageCodes, voice, branch]) =>
    Object.freeze({
      group,
      model,
      languageCodes: Object.freeze(languageCodes),
      voice,
      branch,
    }),
  ),
);
// What the earlier probes asked. Their receipts are still priced.
const earlierProbeGroups = [
  // Runs 29 and 30.
  ["consent", "other_consent", "consent_language", "refusal"].map((group) => ({
    group,
  })),
  // Run 31.
  [
    ["a_consent", profile.model],
    ["b_refusal", profile.model],
    ["c_named_consent", profile.model],
    ["d_consent_no_hint", profile.model],
    ["e_consent_no_silence", newerModel],
    ["f_consent", newerModel],
    ["g_named_consent", newerModel],
    ["h_refusal", newerModel],
  ].map(([group, model]) => ({ group, model })),
];

// A real caller asks the driver's AI to repeat itself at most twice before
// giving up; a third unmapped question still stalls as no_branch rather
// than loop forever on a question this script can never recognize.
export const pardonLimit = 2;

const confirmPhrasing = /確認|确认|正確|正确|核對|核对|對嗎|对吗/;
const PICKUP_STREET = "中山路";
const DROPOFF_STREET = "中央路";

// A confirmation-style question can repeat a street name that does not
// belong to the fixed script. Only affirm when every street it names is
// one this caller already gave; otherwise recite the correct address.
function contradictsScript(q, field) {
  const streets = q.match(/[一-鿿]{1,4}路/gu) || [];
  if (field === "pickup")
    return streets.some((s) => !s.includes(PICKUP_STREET));
  if (field === "dropoff")
    return streets.some((s) => !s.includes(DROPOFF_STREET));
  return streets.some(
    (s) => !s.includes(PICKUP_STREET) && !s.includes(DROPOFF_STREET),
  );
}

// Text stays in memory. Only the branch name belongs in the receipt.
// A conversational question can never authorize the final decision.
// "affirm" only agrees that already-given information is correct; it
// is never confused with the final confirm/reject decision below.
export function answerQuestion(text, previous) {
  const q = text.replace(/\s+/gu, "");
  const pickup =
    /上[車车]|出[發发]地|[從从]哪|哪.{0,3}出[發发]|接您|接你|目前位置|中山路|起[點点]/.test(
      q,
    );
  const dropoff = /目的地|下[車车]|去哪|到哪|前往|中央路|[終终][點点]/.test(q);
  let field = null;
  if (pickup && dropoff) field = "route";
  else if (pickup) field = "pickup";
  else if (dropoff) field = "dropoff";
  else if (/[幾几](位|名|[個个]?人)|人数|人數|行李|乘客|車型|车型/.test(q))
    field = "party";
  else if (/時間|时间|几点|幾點|現在|现在|預約|预约/.test(q)) field = "timing";
  else if (/電話|电话|聯絡|联络|联系|本人/.test(q)) field = "contact";
  if (
    field &&
    confirmPhrasing.test(q) &&
    previous.includes(field) &&
    !contradictsScript(q, field)
  )
    return "affirm";
  if (field === "route") return previous.includes("route") ? "repeat" : "route";
  if (field) return field;
  if (confirmPhrasing.test(q)) return "repeat";
  if (/[幫帮]您叫[車车]|需要.{0,6}(服[務务]|[幫帮]助)|再[說说]一次/.test(q))
    return "request";
  if (q && previous.filter((t) => t === "pardon").length < pardonLimit)
    return "pardon";
  return null;
}

export function nextTurn({
  scenario,
  history,
  session,
  ready,
  question,
  armed,
  drained,
}) {
  if (!cases.includes(scenario)) throw Error("invalid_case");
  if (history.length >= maxTurns) throw Error("turn_limit");
  if (
    !session ||
    session.control_owner !== "ai" ||
    session.dialog_state === "closed" ||
    !ready ||
    !drained ||
    history.some((t) => t === "confirm" || t === "reject")
  )
    return null;
  if (!history.length)
    return session.confirmation_state === "absent" ? "request" : null;
  if (session.confirmation_state === "awaiting_answer") {
    if (
      !armed ||
      !session.active_confirmation_id ||
      armed.confirmation !== session.active_confirmation_id ||
      armed.session !== session.voice_session_id ||
      session.armed_after_playback_seq == null ||
      !Number.isSafeInteger(armed.sequence) ||
      armed.sequence < 0 ||
      !Number.isSafeInteger(armed.generation) ||
      armed.generation < 1 ||
      armed.sequence !== Number(session.armed_after_playback_seq) ||
      armed.generation !== session.playback_generation ||
      session.state !== "awaiting_answer" ||
      session.effect !== "create_booking" ||
      session.timing !== "on_demand" ||
      !session.route_matches
    )
      return null;
    return scenario === "B01" ? "confirm" : "reject";
  }
  if (session.confirmation_state !== "absent" || question == null) return null;
  const next = answerQuestion(question, history);
  if (history.filter((t) => t === next).length >= 3)
    throw Error("needs_input_loop");
  return next;
}
