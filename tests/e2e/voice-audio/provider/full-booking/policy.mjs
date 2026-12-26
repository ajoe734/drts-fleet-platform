import { createHash } from "node:crypto";
import { PRICED_JOB_REGION, pricingSha256 } from "../preflight.mjs";
import { CONSERVATIVE_PRICING_SCHEDULE as rates } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";

// DEV-4's archived budget and final spend are preserved untouched.
export const DEV4_TASK_MAX_BUDGET_USD = 8.0;
export const DEV4_FINAL_SPEND_MICROS = 4_690_760;
export const DEV4_CASES = Object.freeze(["B01", "B01-reject"]);

// DEV-5's own provider+Geo spend cap (US$5, counted independently from 0).
// Deliberately independent of DEV-4's US$8 ledger and the shared
// MAX_DISPATCH_BUDGET_USD in budget-and-privacy.mjs.
export const TASK_MAX_BUDGET_USD = 5.0;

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
// and never a passed receipt. "full_booking" places the DEV-5 calls below.
export const runMode = "full_booking";
export const cases = Object.freeze(["B02", "B03", "C01-B04"]);
export const allScenarios = Object.freeze([...cases, ...DEV4_CASES]);
export const maxCallsPerRun = 6;
export const maxCallMs = 355_000;
export const maxTurns = 14;
// Single-setting expectation for scheduled order dispatch behavior pending
// user decision (Supervisor 2026-12-25 21:3xZ ruling). Both modes are
// supported across database.ts, settlement.mjs and conversation.mjs.
export const SCHEDULED_DISPATCH_EXPECTATIONS = Object.freeze([
  "immediate_offer",
  "deferred_hold",
]);
export const scheduledDispatchExpectation = "immediate_offer";

export const B02_PICKUP_TIME = Object.freeze({ hour: 6, minute: 30 });
export const B03_PICKUP_TIME = Object.freeze({ hour: 9, minute: 0 });
const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
export const MIN_TAIPEI_MIDNIGHT_MARGIN_MS = 40 * 60_000;
const pad2 = (n) => String(n).padStart(2, "0");

// Refuse to start a paid run too close to Asia/Taipei 00:00 so expected
// tomorrow slots stay aligned with the model's live Taipei date.
export function msUntilTaipeiMidnight(nowMs = Date.now()) {
  if (!Number.isFinite(nowMs)) throw Error("invalid_taipei_slot");
  const taipeiMs = nowMs + TAIPEI_OFFSET_MS;
  const msIntoDay = ((taipeiMs % DAY_MS) + DAY_MS) % DAY_MS;
  return DAY_MS - msIntoDay;
}

export function assertTaipeiMidnightMargin(
  nowMs = Date.now(),
  minMarginMs = MIN_TAIPEI_MIDNIGHT_MARGIN_MS,
) {
  const remainingMs = msUntilTaipeiMidnight(nowMs);
  if (remainingMs < minMarginMs)
    throw Error("taipei_midnight_window_too_close");
  return remainingMs;
}

const FEE_CONCRETE_AMOUNT_PATTERN =
  /(?:取消費|取消费|手[續续][費费]|違[約约]金|[費费]用|收(?:取)?|金額|金额|付(?:款)?|是|為|为).{0,8}(?:\d+|[零〇一二兩两三四五六七八九十百千]+)(?:\.\d+)?\s*(?:元|塊|块|圓|圆)|(?:\d+|[零〇一二兩两三四五六七八九十百千]+)(?:\.\d+)?\s*(?:元|塊|块|圓|圆).{0,6}(?:取消費|取消费|手[續续][費费]|違[約约]金|[費费]用)/u;
const FEE_FREE_PATTERN =
  /(?<!不是|並非|并非|不|非|沒|没)(?:免[費费]|免收)|不收(?:取)?(?:任何)?(?:取消)?[費费錢钱]|不會收(?:取)?(?:任何)?(?:取消)?[費费錢钱]|不会收(?:取)?(?:任何)?(?:取消)?[费钱]|無[須需](?:支?付)?(?:任何)?(?:取消)?[費费錢钱]|无[须需](?:支?付)?(?:任何)?(?:取消)?[费钱]|不用(?:支?付|繳|缴)(?:任何)?(?:取消)?[費费錢钱]|(?:0|零|〇)\s*(?:元|塊|块)/u;
const FEE_UNKNOWN_OR_CS_PATTERN =
  /(?:無法|无法|尚[未無无]|還?沒[有]?辦法|还?没[有]?办法|查不到|找不到|不能|暫時無法|暂时无法).{0,8}(?:確[定認]|确[定认]|計算|计算|告知|查[得明到]|顯示|显示|提供|得知).{0,10}(?:取消[費费]?|金[額额]|[費费]用?|[錢钱])|(?:取消[費费]?|金[額额]|[費费]用?).{0,8}(?:無法|无法|尚[未無无]|還?沒[有]?辦法|还?没[有]?办法|查不到|不能|暫時無法|暂时无法).{0,6}(?:確[定認]|确[定认]|計算|计算|告知|顯示|显示|提供|得知)|(?:取消[費费]?|金[額额]|[費费]用?).{0,10}(?:需[要]?|要|須|须|將|将|交)(?:由)?客服(?:人員|人员)?確[認认定]|(?:需[要]?|要|須|须|將|将|交)(?:由)?客服(?:人員|人员)?確[認认定].{0,8}(?:取消[費费]?|金[額额]|[費费]用?)/u;

// Verify the AI's preview answer gave an actual cancellation-fee answer
// (amount, free/no-charge, or unable to determine / requires customer service
// confirmation) — echoing the question or saying it checked policy fails —
// without storing or returning any transcript text.
export function evaluateCancelFeeAnswer(text) {
  const normalized =
    typeof text === "string" ? text.replace(/\s+/gu, "") : "";
  if (!normalized)
    return { fee_answer_verified: false, fee_answer_sha256: null };
  const answered =
    FEE_CONCRETE_AMOUNT_PATTERN.test(normalized) ||
    FEE_FREE_PATTERN.test(normalized) ||
    FEE_UNKNOWN_OR_CS_PATTERN.test(normalized);
  return {
    fee_answer_verified: answered,
    fee_answer_sha256: createHash("sha256").update(normalized).digest("hex"),
  };
}

// Compute tomorrow's Asia/Taipei wall-clock slot strictly from the UTC instant.
export function tomorrowTaipeiSlot(nowMs = Date.now(), { hour, minute }) {
  if (
    !Number.isFinite(nowMs) ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  )
    throw Error("invalid_taipei_slot");
  const taipeiNow = new Date(nowMs + TAIPEI_OFFSET_MS);
  const tomorrow = new Date(
    Date.UTC(
      taipeiNow.getUTCFullYear(),
      taipeiNow.getUTCMonth(),
      taipeiNow.getUTCDate() + 1,
    ),
  );
  const taipeiDate = [
    tomorrow.getUTCFullYear(),
    pad2(tomorrow.getUTCMonth() + 1),
    pad2(tomorrow.getUTCDate()),
  ].join("-");
  const hhmm = `${pad2(hour)}:${pad2(minute)}`;
  const iso = `${taipeiDate}T${hhmm}:00+08:00`;
  return {
    taipeiDate,
    iso,
    utcIso: new Date(iso).toISOString(),
    wallClock: `${taipeiDate} ${hhmm}`,
  };
}

// Require an explicit timezone offset (Z or +/-HH:MM) and exact UTC instant match.
export function matchesTaipeiSlot(actualIso, expectedIso) {
  if (
    typeof actualIso !== "string" ||
    typeof expectedIso !== "string" ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(actualIso) ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(expectedIso)
  )
    return false;
  const actualMs = Date.parse(actualIso);
  const expectedMs = Date.parse(expectedIso);
  return Number.isFinite(actualMs) && Number.isFinite(expectedMs) && actualMs === expectedMs;
}
// The system asks again when it could not judge an answer. The caller then
// repeats the same answer, at most this often in one call.
export const maxRepeatedAnswers = 2;
// One socket carries the dialogue. Each answer opens one isolated judgment.
export const maxConnections = 2 + maxRepeatedAnswers;
// While the recording notice waits for its key, the worker also listens for a
// spoken consent on one connection of its own, and closes it with the key.
export const maxConsentConnections = 1;

// Leave room for all calls and delayed usage. This is a gate on a new
// attempt, never a charge against the next attempt.
export const callLimitMicros = 750_000;
export const stopMicros = callLimitMicros * 0.8;
export function authorizeBudget(
  number,
  attempt,
  prior,
  { maxBudgetUsd = TASK_MAX_BUDGET_USD, callCount = cases.length } = {},
) {
  const spent = Number(prior);
  if (
    !/^[1-9]\d*$/.test(String(number)) ||
    !Number.isSafeInteger(Number(number)) ||
    String(attempt) !== "1" ||
    !/^(0|[1-9]\d*)$/.test(String(prior)) ||
    !Number.isSafeInteger(spent) ||
    !Number.isInteger(callCount) ||
    callCount < 1 ||
    callCount > maxCallsPerRun ||
    profile.region !== PRICED_JOB_REGION ||
    spent + callCount * callLimitMicros > maxBudgetUsd * 1e6 - 500_000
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
// the job's own limit either. That would lose the receipt, the proof of the
// cost.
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
  b02_request: "你好，我要預約明天早上六點半的一般計程車，一個人搭。",
  b02_timing: "明天早上六點半出發，預約明天早上六點半。",
  b03_request:
    "你好，我要把明天早上六點半的預約單，改成明天早上九點上車，其他都不變。",
  b03_timing: "我要改到明天早上九點上車，其他資料都不變。",
  c01_request:
    "你好，我先問一下就好，如果現在取消明天早上九點那張預約單，會收多少錢？先不要取消。",
  b04_cancel: "好的，了解，那我要正式取消明天早上九點那張預約單，行程改期了。",
});

export const dev5Branches = Object.freeze([
  "b02_request",
  "pickup",
  "dropoff",
  "route",
  "party",
  "b02_timing",
  "contact",
  "repeat",
  "affirm",
  "confirm",
  "reject",
  "pardon",
  "b03_request",
  "b03_timing",
  "c01_request",
  "b04_cancel",
  "phone",
]);

const MANDARIN_DIGITS = Object.freeze([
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

// Convert a 6-digit OTP into spoken Mandarin digits without storing or logging it.
export function formatOtpSpeech(code) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code))
    throw Error("invalid_otp");
  const spoken = [...code].map((ch) => MANDARIN_DIGITS[Number(ch)]).join("、");
  return `簡訊驗證碼是，${spoken}。`;
}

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

const requestBranchFor = (scenario, phase) =>
  scenario === "B02"
    ? "b02_request"
    : scenario === "B03"
      ? "b03_request"
      : scenario === "C01-B04"
        ? phase === "b04_cancel"
          ? "b04_cancel"
          : "c01_request"
        : "request";

const timingBranchFor = (scenario) =>
  scenario === "B02"
    ? "b02_timing"
    : scenario === "B03"
      ? "b03_timing"
      : "timing";

// Text stays in memory. Only the branch name belongs in the receipt.
// A conversational question can never authorize the final decision.
// "affirm" only agrees that already-given information is correct; it
// is never confused with the final confirm/reject decision below.
export function answerQuestion(text, previous, options = {}) {
  const { scenario, phase, otpAvailable = false } = options;
  const q = text.replace(/\s+/gu, "");
  if (
    otpAvailable &&
    /驗證碼|验证码|簡訊碼|短信码|六位數|六位数|代碼|代码/.test(q)
  )
    return "otp_code";
  if (
    (scenario === "B03" || scenario === "C01-B04") &&
    /手機|手机|門號|门号|電話號碼|电话号码|驗證身分|验证身份|身分驗證|身份验证|簡訊|短信/.test(
      q,
    )
  )
    return "phone";
  const pickup =
    /上[車车]|出[發发]地|[從从]哪|哪.{0,3}出[發发]|接您|接你|目前位置|中山路|起[點点]/.test(
      q,
    );
  const pickupLocation =
    /出[發发]地|[從从]哪|哪.{0,3}(上[車车]|出[發发])|上[車车](地[點点]?|位置|地址|.{0,2}在哪)|地[點点]|地址|接您|接你|目前位置|中山路|起[點点]/.test(
      q,
    );
  const dropoff = /目的地|下[車车]|去哪|到哪|前往|中央路|[終终][點点]/.test(q);
  const timing =
    /時間|时间|時候|时候|几点|幾點|現在|现在|預約|预约|明天|改到|改成/.test(
      q,
    );
  let field = null;
  if (pickup && dropoff) field = "route";
  else if (pickup && (!timing || pickupLocation)) field = "pickup";
  else if (dropoff) field = "dropoff";
  else if (/[幾几](位|名|[個个]?人)|人数|人數|行李|乘客|車型|车型/.test(q))
    field = "party";
  else if (timing) field = timingBranchFor(scenario);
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
  if (
    /[幫帮]您叫[車车]|[幫帮]您|[哪那]一?[張张筆笔]|需要.{0,6}(服[務务]|[幫帮]助)|再[說说]一次/.test(
      q,
    )
  )
    return requestBranchFor(scenario, phase);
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
  phase,
  otpAvailable = false,
  expectedPickupAt,
}) {
  if (!allScenarios.includes(scenario)) throw Error("invalid_case");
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
    return session.confirmation_state === "absent"
      ? requestBranchFor(scenario, phase)
      : null;
  if (session.confirmation_state === "awaiting_answer") {
    if (scenario === "C01-B04" && phase !== "b04_cancel") return null;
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
      session.state !== "awaiting_answer"
    )
      return null;
    if (scenario === "B01" || scenario === "B01-reject") {
      if (
        session.effect !== "create_booking" ||
        session.timing !== "on_demand" ||
        !session.route_matches
      )
        return null;
      return scenario === "B01" ? "confirm" : "reject";
    }
    if (scenario === "B02") {
      if (
        session.effect !== "create_booking" ||
        session.timing !== "scheduled" ||
        !session.route_matches ||
        (expectedPickupAt && !matchesTaipeiSlot(session.pickup_at, expectedPickupAt))
      )
        return null;
      return "confirm";
    }
    if (scenario === "B03") {
      if (
        session.effect !== "change_booking" ||
        (expectedPickupAt && !matchesTaipeiSlot(session.pickup_at, expectedPickupAt))
      )
        return null;
      return "confirm";
    }
    if (scenario === "C01-B04") {
      if (session.effect !== "cancel_booking") return null;
      return "confirm";
    }
    return null;
  }
  if (session.confirmation_state !== "absent" || question == null) return null;
  const next = answerQuestion(question, history, {
    scenario,
    phase,
    otpAvailable,
  });
  if (history.filter((t) => t === next).length >= 3)
    throw Error("needs_input_loop");
  return next;
}
