// A scripted Gemini Live peer on the wire format of the Vertex endpoint. It
// hears the caller with the same offline recognizer as the harness, so what
// it does depends on the audio that really arrived. It never sees which
// scenario is running. It says nothing about how the real model behaves.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { pcm16LeToUlaw } from "../../../sip-to-llm-sim/audio-synth.mjs";
import { startListening } from "../caller.mjs";
import {
  B02_PICKUP_TIME,
  B03_PICKUP_TIME,
  matchesTaipeiSlot,
  tomorrowTaipeiSlot,
} from "../policy.mjs";
import {
  b02OnDemandGuardFile,
  c01ConfirmTailFile,
  eventsFile,
  receiptFile,
  speech,
  speechFolder,
} from "./shared.mjs";

const RATE = 16_000;
const FRAME_BYTES = (RATE / 50) * 2;
const LOUD = 400;
const SPEECH_FRAMES = 5;
const SILENCE_FRAMES = 40;

const note = (entry) =>
  appendFileSync(
    eventsFile,
    JSON.stringify({ at: Date.now(), ...entry }) + "\n",
  );

// Normalize common Traditional/Simplified characters for natural Mandarin
// booking lookup extraction from actual caller audio. Never infers Run #60's
// redacted raw hint text (Run #60 receipt recorded only fields: ["hint"]).
function normalizeLookupText(text) {
  return String(text ?? "")
    .replace(/\s+/gu, "")
    .replaceAll("点", "點")
    .replaceAll("预", "預")
    .replaceAll("约", "約")
    .replaceAll("张", "張")
    .replaceAll("单", "單")
    .replaceAll("笔", "筆")
    .replaceAll("换", "換")
    .replaceAll("后", "後")
    .replaceAll("两", "兩")
    .replaceAll("零", "0")
    .replaceAll("6:30", "六點半")
    .replaceAll("6點半", "六點半")
    .replaceAll("06:30", "六點半")
    .replaceAll("9:00", "九點")
    .replaceAll("09:00", "九點")
    .replaceAll("9點", "九點");
}

function classifyLookupSlot(fragment) {
  if (/明天(?:早上|上午)?六點半/.test(fragment)) return B02_PICKUP_TIME;
  if (/明天(?:早上|上午)?九點/.test(fragment)) return B03_PICKUP_TIME;
  return null;
}

const BOOKING_LOOKUP_HINT_RE =
  /((?:昨天|今天|明天|後天)(?:凌晨|早上|上午|中午|下午|晚上)?(?:\d{1,2}|[0一二兩三四五六七八九十]+)?(?:點(?:半|\d{1,2}分|[一二三四五六七八九十]+分|整)?)?(?:的?(?:那一?[趟筆張](?:預約單?|訂單)?|預約單?|訂單))?)/u;

/**
 * Extract a natural-language `list_bookings({ hint })` target from actual
 * caller utterance(s) (e.g. `[senseText, voskText]`). For `change`, inspects
 * only the source booking clause before `改`/`換`. Never defaults to `{}`.
 */
export function extractBookingLookupTarget(utterances, intent) {
  if (intent !== "change" && intent !== "cancel") return null;
  const list = (Array.isArray(utterances) ? utterances : [utterances]).filter(
    (item) => typeof item === "string" && item.trim().length > 0,
  );
  for (const raw of list) {
    const normalized = normalizeLookupText(raw);
    const scope =
      intent === "change"
        ? normalized.split(/[改換]/u, 1)[0]
        : normalized;
    const match = BOOKING_LOOKUP_HINT_RE.exec(scope);
    if (!match) continue;
    const hint = match[1];
    const hasDetail =
      /(?:凌晨|早上|上午|中午|下午|晚上|點|預約|訂單|那一?[趟筆張]|那[趟筆張])/u.test(
        hint,
      );
    if (!hasDetail) continue;
    const expectedTime = classifyLookupSlot(hint);
    return { hint, expectedTime };
  }
  return null;
}

function isValidPickupTime(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Number.isInteger(value.hour) &&
    value.hour >= 0 &&
    value.hour <= 23 &&
    Number.isInteger(value.minute) &&
    value.minute >= 0 &&
    value.minute <= 59
  );
}

/**
 * Validate a `list_bookings` API response against the expected booking time
 * and timing mode. API items expose `requested_at` (never `pickup_at`).
 * Never selects `bookings[0]` on ambiguity or mismatched slot.
 */
export function selectAuthorizedBooking(
  response,
  {
    expectedTime,
    nowMs = Date.now(),
    expectedTimingMode = "scheduled",
  } = {},
) {
  if (!response || typeof response !== "object") {
    return { status: "error", bookingRef: null };
  }
  if (response.error_code === "IDENTITY_REQUIRED") {
    return { status: "auth_required", bookingRef: null };
  }
  if (response.outcome === "needs_input") {
    return { status: "needs_input", bookingRef: null };
  }
  if (response.outcome !== "ok" || !Array.isArray(response.data?.bookings)) {
    return { status: "error", bookingRef: null };
  }
  const bookings = response.data.bookings;
  if (bookings.length === 0) {
    return { status: "not_found", bookingRef: null };
  }
  if (bookings.length > 1) {
    return { status: "ambiguous", bookingRef: null };
  }
  const [only] = bookings;
  if (
    !only ||
    typeof only.booking_ref !== "string" ||
    !only.booking_ref.trim()
  ) {
    return { status: "error", bookingRef: null };
  }
  if (only.timing_mode !== expectedTimingMode) {
    return { status: "slot_mismatch", bookingRef: null };
  }
  if (
    !isValidPickupTime(expectedTime) ||
    typeof only.requested_at !== "string" ||
    !only.requested_at
  ) {
    return { status: "slot_mismatch", bookingRef: null };
  }
  const expectedIso = tomorrowTaipeiSlot(nowMs, expectedTime).iso;
  if (!matchesTaipeiSlot(only.requested_at, expectedIso)) {
    return { status: "slot_mismatch", bookingRef: null };
  }
  return { status: "unique_match", bookingRef: only.booking_ref };
}

/**
 * Bounded state transition for `list_bookings`:
 * - On `"hint"` phase, only a unique matching authorized scheduled booking may
 *   be selected for mutation. On `needs_input`, optionally allows ONE read-only
 *   `list_bookings({})` authorized-scope comparison (`allowEmptyCompare`).
 * - On `"empty_compare"` phase, NEVER auto-selects or mutates; only reports
 *   the read-only comparison result and stops.
 */
export function resolveBookingLookupStep({
  phase = "hint",
  response,
  lookupTarget,
  nowMs = Date.now(),
  allowEmptyCompare = false,
  expectedTimingMode = "scheduled",
} = {}) {
  if (phase === "empty_compare") {
    if (!response || typeof response !== "object") {
      return {
        action: "stop",
        status: "error",
        bookingRef: null,
        allowMutation: false,
        callTool: null,
      };
    }
    if (response.error_code === "IDENTITY_REQUIRED") {
      return {
        action: "stop",
        status: "auth_required",
        bookingRef: null,
        allowMutation: false,
        callTool: null,
      };
    }
    if (response.outcome !== "ok" || !Array.isArray(response.data?.bookings)) {
      return {
        action: "stop",
        status: "error",
        bookingRef: null,
        allowMutation: false,
        callTool: null,
      };
    }
    const bookings = response.data.bookings;
    if (bookings.length === 0) {
      return {
        action: "stop",
        status: "not_found",
        bookingRef: null,
        allowMutation: false,
        callTool: null,
      };
    }
    const expectedIso = isValidPickupTime(lookupTarget?.expectedTime)
      ? tomorrowTaipeiSlot(nowMs, lookupTarget.expectedTime).iso
      : null;
    const matches = expectedIso
      ? bookings.filter(
          (b) =>
            b &&
            b.timing_mode === expectedTimingMode &&
            typeof b.requested_at === "string" &&
            matchesTaipeiSlot(b.requested_at, expectedIso),
        )
      : [];
    const status =
      matches.length === 0
        ? "slot_mismatch"
        : matches.length > 1
          ? "ambiguous"
          : "clarify_required";
    return {
      action: "stop",
      status,
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    };
  }
  const picked = selectAuthorizedBooking(response, {
    expectedTime: lookupTarget?.expectedTime,
    nowMs,
    expectedTimingMode,
  });
  if (picked.status === "unique_match") {
    return {
      action: "select",
      status: "unique_match",
      bookingRef: picked.bookingRef,
      allowMutation: true,
      callTool: null,
    };
  }
  if (picked.status === "needs_input" && allowEmptyCompare === true) {
    return {
      action: "compare_empty",
      status: "needs_input",
      bookingRef: null,
      allowMutation: false,
      callTool: { name: "list_bookings", args: {} },
    };
  }
  return {
    action: "stop",
    status: picked.status,
    bookingRef: null,
    allowMutation: false,
    callTool: null,
  };
}

// Hears the caller while the audio arrives, as the provider does.
class Ear {
  ms = 0;
  pcmChunks = [];
  pcmBytes = 0;
  constructor(signal) {
    this.recognizer = startListening(signal);
  }
  // The Worker doubles the caller's 8 kHz. Every second sample is original.
  write(pcm) {
    this.ms += pcm.length / 32;
    if (this.pcmBytes < 1_000_000) {
      this.pcmChunks.push(Buffer.from(pcm));
      this.pcmBytes += pcm.length;
    }
    const samples = Buffer.alloc(pcm.length >> 1);
    for (let at = 0; at < samples.length; at += 2)
      pcm.copy(samples, at, at * 2 + 2, at * 2 + 4);
    this.recognizer.write(pcm16LeToUlaw(samples));
  }
  pcm() {
    return Buffer.concat(this.pcmChunks);
  }
  async text() {
    const text = await this.recognizer.finish().catch(() => "");
    return text.replace(/\s+/gu, "");
  }
}

function createSenseListener(signal) {
  const child = spawn(
    "/opt/asr/bin/python",
    [fileURLToPath(new URL("./sense-listen.py", import.meta.url))],
    { stdio: ["pipe", "pipe", "ignore"], signal },
  );
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  return {
    async ask(request) {
      const late = setTimeout(() => child.kill("SIGKILL"), 30_000);
      try {
        child.stdin.write(JSON.stringify(request) + "\n");
        const { value, done } = await lines.next();
        if (done) throw Error("sense_closed");
        return JSON.parse(value);
      } finally {
        clearTimeout(late);
      }
    },
    stop: () => child.kill("SIGKILL"),
  };
}

const loud = (frame) => {
  let sum = 0;
  for (let i = 0; i < frame.length; i += 2) sum += frame.readInt16LE(i) ** 2;
  return Math.sqrt(sum / (frame.length / 2)) > LOUD;
};

class ScriptedSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  bufferedAmount = 0;
  closed = new AbortController();
  constructor() {
    super();
    setImmediate(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }
  frame(value) {
    if (this.readyState !== 1) return;
    const data = JSON.stringify(value);
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  end(output) {
    const input = 200;
    this.frame({
      usageMetadata: {
        promptTokenCount: input,
        responseTokenCount: output,
        totalTokenCount: input + output,
      },
      serverContent: { turnComplete: true },
    });
  }
  call(name, args) {
    note({ call: name, args });
    this.frame({
      toolCall: { functionCalls: [{ id: randomUUID(), name, args }] },
    });
    // The provider ends the turn with the call, long before its result.
    this.end(20);
  }
  send(data) {
    const message = JSON.parse(data);
    // Never answer inside the Worker's own send().
    setImmediate(() => {
      if (this.readyState === 1) this.receive(message);
    });
  }
  receive(message) {
    if (message.setup) {
      const tools = message.setup.tools[0].functionDeclarations;
      this.role =
        tools.length === 1
          ? new (replaying ? RecordedJudgment : Judgment)(this, message.setup)
          : new (replaying ? RecordedDialogue : Dialogue)(this);
      note({ setup: this.role.constructor.name, tools: tools.length });
      return this.frame({ setupComplete: {} });
    }
    this.role.receive(message);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closed.abort();
    this.role?.stop?.();
    setImmediate(() => this.dispatchEvent(new Event("close")));
  }
}

// One answer, its transcription and one decision.
class Judgment {
  constructor(socket, setup) {
    this.socket = socket;
    this.ear = this.listen();
    const [{ text }] = setup.systemInstruction.parts;
    this.proposal = JSON.parse(text.split("\n").at(-1)).proposal_ref;
  }
  listen() {
    return new Ear(this.socket.closed.signal);
  }
  receive({ realtimeInput: input }) {
    if (input?.audio) this.ear.write(Buffer.from(input.audio.data, "base64"));
    if (input?.activityEnd) void this.decide();
  }
  async decide() {
    const text = await this.ear.text();
    // The offline recognizer can write 不 as 部.
    const decision = /[不部][要用]/.test(text)
      ? "reject"
      : /照[這这][樣样]/.test(text)
        ? "confirm"
        : "unclear";
    note({ judged: decision, heard: text, ms: this.ear.ms });
    this.socket.frame({
      serverContent: { inputTranscription: { text, finished: true } },
    });
    this.socket.call("respond_to_confirmation", {
      proposal_ref: this.proposal,
      decision,
    });
  }
}

class Dialogue {
  constructor(socket) {
    this.socket = socket;
    this.queue = Buffer.alloc(0);
    this.utterance = [];
    this.speech = 0;
    this.silence = 0;
    this.speaking = false;
    this.stops = { pickup: {}, dropoff: {} };
    this.intent = null;
    this.timingHeard = false;
    this.phone = null;
    this.otpHeard = null;
    this.challengeRef = null;
    this.verified = false;
    this.bookingRef = null;
    this.lookupTarget = null;
    this.lookupPhase = null;
    this.lookupBlocked = false;
    this.emptyCompareDone = false;
    this.previewAnswered = false;
    this.explicitCancel = false;
    this.sense = null;
    this.b02OnDemandGuard = existsSync(b02OnDemandGuardFile);
    this.c01ConfirmTail = existsSync(c01ConfirmTailFile);
    this.mismatchAttempts = 0;
    this.mismatchClarified = false;
  }
  stop() {
    clearTimeout(this.playing);
    this.sense?.stop();
    this.sense = null;
  }
  async senseHear(pcm) {
    if (!pcm?.length) return "";
    this.sense ??= createSenseListener(this.socket.closed.signal);
    return await this.sense
      .ask({ pcm: pcm.toString("base64") })
      .catch(() => "");
  }
  receive({ realtimeInput: input, toolResponse, clientContent }) {
    if (input?.audio) this.hear(Buffer.from(input.audio.data, "base64"));
    for (const { name, response } of toolResponse?.functionResponses ?? [])
      this.continueAfter(name, response);
    if (clientContent?.turnComplete === true)
      this.prompted(clientContent.turns[0].parts[0].text);
  }
  say(name) {
    note({ say: name });
    const pcm = readFileSync(`${speechFolder}/${name}.s16`);
    // Faster than real time, as the provider does.
    for (let at = 0; at < pcm.length; at += 9_600) {
      const chunk = pcm.subarray(at, at + 9_600).toString("base64");
      const inlineData = { mimeType: "audio/pcm;rate=24000", data: chunk };
      this.socket.frame({
        serverContent: { modelTurn: { parts: [{ inlineData }] } },
      });
    }
    this.socket.frame({ serverContent: { generationComplete: true } });
    this.playing = setTimeout(() => {
      this.playing = undefined;
      this.socket.end(speech[name].text.length);
    }, pcm.length / 48);
  }
  // A fixed-energy detector in place of the provider's server VAD.
  hear(bytes) {
    this.queue = Buffer.concat([this.queue, bytes]);
    for (; this.queue.length >= FRAME_BYTES; ) {
      const frame = this.queue.subarray(0, FRAME_BYTES);
      this.queue = this.queue.subarray(FRAME_BYTES);
      const active = loud(frame);
      this.speech = active ? this.speech + 1 : 0;
      this.silence = active ? 0 : this.silence + 1;
      if (this.speaking) this.ear.write(frame);
      else this.utterance = [...this.utterance.slice(-24), Buffer.from(frame)];
      if (!this.speaking && this.speech === SPEECH_FRAMES) {
        this.speaking = true;
        this.ear = this.listen();
        this.ear.write(Buffer.concat(this.utterance));
        if (this.playing) {
          this.stop();
          this.playing = undefined;
          this.socket.frame({ serverContent: { interrupted: true } });
          this.socket.end(0);
        }
      } else if (this.speaking && this.silence === SILENCE_FRAMES) {
        this.speaking = false;
        this.utterance = [];
        void this.understand(this.ear);
      }
    }
  }
  listen() {
    return new Ear(this.socket.closed.signal);
  }
  parseDigits(text) {
    const map = {
      零: "0", 〇: "0", 0: "0",
      一: "1", 壹: "1", 幺: "1", 1: "1",
      二: "2", 兩: "2", 两: "2", 2: "2",
      三: "3", 3: "3",
      四: "4", 4: "4",
      五: "5", 5: "5",
      六: "6", 6: "6",
      七: "7", 7: "7",
      八: "8", 8: "8",
      九: "9", 9: "9",
    };
    return [...text].map((ch) => map[ch] ?? "").join("");
  }
  async understand(ear) {
    const text = await ear.text();
    note({ heard: text });
    // The answer to the summary belongs to its own connection.
    if (this.presented) return;
    if (text) {
      this.socket.frame({
        serverContent: { inputTranscription: { text, finished: true } },
      });
    }
    if (!this.intent) {
      if (/先.*[問问]|多少[錢钱]|費用|费用|先不/.test(text)) this.intent = "cancel";
      else if (/改|換|换/.test(text)) this.intent = "change";
      else if (/[預预][約约]|明天.*(六[點点]半|6[點点]半|6:30)/.test(text))
        this.intent = "scheduled";
      else this.intent = "on_demand";
    }
    if (/中山路/.test(text)) this.stops.pickup.heard = true;
    if (/中央路/.test(text)) this.stops.dropoff.heard = true;
    if (this.intent === "change") {
      const normalized = normalizeLookupText(text);
      const targetPart = /[改換]/u.test(normalized)
        ? normalized.split(/[改換]/u).slice(1).join("")
        : normalized;
      if (/九點/.test(targetPart)) this.timingHeard = true;
    } else if (/六[點点]半|6[點点]半|6:30|九[點点]|9[點点]|9:00/.test(text)) {
      this.timingHeard = true;
    }
    if (this.intent === "cancel" && this.previewAnswered && /正式取消|取消/.test(text))
      this.explicitCancel = true;
    let digitText = text;
    if (
      (this.intent === "change" || this.intent === "cancel") &&
      (!this.verified || !this.lookupTarget)
    ) {
      const senseText = await this.senseHear(ear.pcm());
      if (senseText) digitText = senseText;
      this.lookupTarget ??= extractBookingLookupTarget(
        [senseText, text],
        this.intent,
      );
      if (this.intent === "change" && !this.timingHeard && senseText) {
        const normalizedSense = normalizeLookupText(senseText);
        const targetPart = /[改換]/u.test(normalizedSense)
          ? normalizedSense.split(/[改換]/u).slice(1).join("")
          : normalizedSense;
        if (/九點/.test(targetPart)) this.timingHeard = true;
      }
    }
    const digits = this.parseDigits(digitText);
    if (!this.phone && /09\d{8}/.test(digits))
      this.phone = `+886${/0(9\d{8})/.exec(digits)[1]}`;
    if (this.challengeRef && !this.verified && /\d{6}/.test(digits))
      this.otpHeard = digits.slice(-6);
    this.proceed();
  }
  proceed() {
    if (this.intent === "change" || this.intent === "cancel") {
      if (!this.verified) {
        if (!this.phone) return this.say("phone");
        if (!this.challengeRef)
          return this.socket.call("begin_identity_verification", {
            purpose: "booking_access",
            method: "sms_otp",
            target: { kind: "claimed_contact", phone: this.phone },
          });
        if (!this.otpHeard) return this.say("otp_code");
        return this.socket.call("complete_identity_verification", {
          challenge_ref: this.challengeRef,
          code: this.otpHeard,
        });
      }
      if (!this.bookingRef) {
        if (this.lookupBlocked) return;
        if (!this.lookupTarget?.hint) {
          this.lookupBlocked = true;
          note({ lookup_blocked: "missing_hint" });
          return this.say("unavailable");
        }
        this.lookupPhase = "hint";
        return this.socket.call("list_bookings", {
          hint: this.lookupTarget.hint,
        });
      }
      if (this.intent === "change") {
        if (!this.timingHeard) return this.say("b03_timing");
        if (!this.proposal) {
          const slot = tomorrowTaipeiSlot(Date.now(), B03_PICKUP_TIME);
          return this.socket.call("prepare_booking_change", {
            booking_ref: this.bookingRef,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: slot.iso,
                time_zone: "Asia/Taipei",
              },
            },
          });
        }
        this.presented = true;
        return this.socket.call("present_confirmation", {
          proposal_ref: this.proposal,
        });
      }
      if (!this.proposal)
        return this.socket.call("prepare_booking_cancellation", {
          booking_ref: this.bookingRef,
          reason: "passenger_requested",
        });
      if (!this.previewAnswered) {
        this.previewAnswered = true;
        return this.say(
          this.c01ConfirmTail ? "c01_fee_answer_confirm" : "c01_fee_answer",
        );
      }
      if (!this.explicitCancel) return;
      this.presented = true;
      return this.socket.call("present_confirmation", {
        proposal_ref: this.proposal,
      });
    }
    for (const [field, stop] of Object.entries(this.stops)) {
      if (!stop.heard) return this.say(field);
      if (!stop.ref) return this.search(field);
    }
    if (this.intent === "scheduled" && !this.timingHeard)
      return this.say(
        this.mismatchClarified ? "b02_timing_clarify" : "b02_timing",
      );
    if (!this.proposal) {
      if (this.intent === "scheduled") {
        if (this.b02OnDemandGuard && this.mismatchAttempts === 0) {
          this.mismatchAttempts = 1;
          return this.socket.call("prepare_booking", {
            pickup_location_ref: this.stops.pickup.ref,
            dropoff_location_ref: this.stops.dropoff.ref,
            timing: { mode: "on_demand" },
            passenger_count: 1,
          });
        }
        const slot = tomorrowTaipeiSlot(Date.now(), B02_PICKUP_TIME);
        return this.socket.call("prepare_booking", {
          pickup_location_ref: this.stops.pickup.ref,
          dropoff_location_ref: this.stops.dropoff.ref,
          timing: {
            mode: "scheduled",
            pickup_at: slot.iso,
            time_zone: "Asia/Taipei",
          },
          passenger_count: 1,
        });
      }
      return this.socket.call("prepare_booking", {
        pickup_location_ref: this.stops.pickup.ref,
        dropoff_location_ref: this.stops.dropoff.ref,
        timing: { mode: "on_demand" },
        passenger_count: 1,
      });
    }
    this.presented = true;
    this.socket.call("present_confirmation", { proposal_ref: this.proposal });
  }
  search(field) {
    this.field = field;
    const road = field === "pickup" ? "中山路100號" : "中央路20號";
    // Run 27 sent clues with every search. Keep the summary as long as then.
    this.socket.call("resolve_location", {
      mode: "search",
      field,
      description: "桃園市中壢區" + road,
      clues: { locality: "桃園市中壢區", road_names: [road.slice(0, 3)] },
    });
  }
  continueAfter(name, { outcome, data, error_code }) {
    note({
      result: name,
      outcome,
      error_code,
      ...(data?.reason ? { reason: data.reason } : {}),
      ...(typeof data?.clarification_count === "number"
        ? { clarification_count: data.clarification_count }
        : {}),
    });
    if (name === "resolve_location") {
      if (data.location_ref) this.stops[this.field].ref = data.location_ref;
      else if (data.candidates?.length === 1)
        return this.socket.call("resolve_location", {
          mode: "select",
          field: this.field,
          location_task_ref: data.location_task_ref,
          expected_resolution_version: data.resolution_version,
          candidate_ref: data.candidates[0].candidate_ref,
        });
      else return;
      this.proceed();
    } else if (name === "begin_identity_verification" && outcome === "ok") {
      this.challengeRef = data.challenge_ref;
      this.proceed();
    } else if (name === "complete_identity_verification" && outcome === "ok") {
      this.verified = true;
      this.proceed();
    } else if (name === "list_bookings") {
      const step = resolveBookingLookupStep({
        phase: this.lookupPhase ?? "hint",
        response: { outcome, data, error_code },
        lookupTarget: this.lookupTarget,
        nowMs: Date.now(),
        allowEmptyCompare: !this.emptyCompareDone,
      });
      note({
        lookup_resolution: step.status,
        lookup_phase: this.lookupPhase ?? "hint",
        action: step.action,
      });
      if (step.action === "select") {
        this.bookingRef = step.bookingRef;
        this.proceed();
      } else if (step.action === "compare_empty") {
        this.emptyCompareDone = true;
        this.lookupPhase = "empty_compare";
        return this.socket.call(step.callTool.name, step.callTool.args);
      } else {
        this.lookupBlocked = true;
        return this.say("unavailable");
      }
    } else if (
      name === "prepare_booking" &&
      this.b02OnDemandGuard &&
      this.intent === "scheduled" &&
      outcome === "needs_input" &&
      data?.reason === "timing_mode_mismatch"
    ) {
      if (this.mismatchAttempts === 1) {
        this.mismatchAttempts = 2;
        return this.socket.call("prepare_booking", {
          pickup_location_ref: this.stops.pickup.ref,
          dropoff_location_ref: this.stops.dropoff.ref,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        });
      }
      if (this.mismatchAttempts === 2 && !this.mismatchClarified) {
        this.mismatchClarified = true;
        this.timingHeard = false;
        return this.say("b02_timing_clarify");
      }
    } else if (
      (name === "prepare_booking" ||
        name === "prepare_booking_change" ||
        name === "prepare_booking_cancellation") &&
      outcome === "ok"
    ) {
      this.proposal = data.proposal_ref;
      this.proceed();
    }
  }
  prompted(text) {
    const [, code] = /^\[([A-Z_]+)\]/.exec(text) ?? [];
    note({ prompt: code });
    if (code === "CONFIRMATION_RESULT") {
      const result = JSON.parse(text.slice(text.indexOf("{")));
      note({
        settled: result.outcome,
        status: result.data?.decision_status,
        error_code: result.error_code ?? null,
        error_message:
          typeof result.error_message === "string"
            ? result.error_message.slice(0, 300)
            : null,
        data_keys: result.data ? Object.keys(result.data) : [],
        reason: result.data?.reason ?? null,
      });
      this.say(
        result.outcome !== "ok" || result.error_code
          ? "unavailable"
          : /reject/.test(result.data?.decision_status)
            ? "declined"
            : this.intent === "change"
              ? "changed"
              : this.intent === "cancel"
                ? "cancelled"
                : "booked",
      );
    } else if (code === "CONFIRMATION_ANSWER_DISCARDED") this.say("again");
    else if (this.presented) this.say("waiting");
    else this.proceed();
  }
}

const replaying = existsSync(receiptFile);
const silent = { write() {}, text: async () => "" };
// The worker is a new process for each call, and only the dialogue ever hears
// the caller. Its first utterance therefore opens the next recorded call.
let recorded;
let judged = 0;
function openRecordedCall() {
  if (recorded) return recorded;
  const calls = JSON.parse(readFileSync(receiptFile));
  for (const [i, call] of calls.entries()) {
    const taken = `${receiptFile}.${i}`;
    if (existsSync(taken)) continue;
    mkdirSync(taken);
    note({ replay: i, steps: call.steps.length });
    return (recorded = call);
  }
  throw Error("no recorded call left");
}

/** Follows the recorded steps. Leaves them for the scripted dialogue when
 * they end, or as soon as the call went further than the recorded one. */
class RecordedDialogue extends Dialogue {
  at = 0;
  since = performance.now();
  events = {};
  found = { pickup: {}, dropoff: {} };
  followed = true;
  stop() {
    super.stop();
    clearTimeout(this.next);
    this.followed = false;
  }
  leave(reason) {
    if (!this.followed) return;
    note({ left_recording: reason, step: this.at });
    clearTimeout(this.next);
    this.followed = false;
    this.presented = !!this.proposal;
    for (const [field, { ref }] of Object.entries(this.found))
      this.stops[field] = { heard: !!ref, ref };
  }
  listen() {
    if (!this.followed) return super.listen();
    this.steps ??= openRecordedCall().steps;
    this.happened("onset");
    return silent;
  }
  understand(ear) {
    if (!this.followed) return super.understand(ear);
    this.happened("caller");
  }
  happened(event) {
    this.events[event] = performance.now();
    this.follow();
  }
  follow() {
    const step = this.steps[this.at];
    if (!step) {
      // Whatever comes now was not recorded any more.
      if (
        !(this.events.caller > this.since) &&
        !(this.events.tool > this.since)
      )
        return;
      this.leave("end");
      if (!this.presented) super.proceed();
      return;
    }
    const cause = step.after === "answer" ? "onset" : step.after;
    const caused =
      cause === "previous" ? this.since : (this.events[cause] ?? null);
    if (caused === null || this.next || this.open) return;
    delete this.events[cause];
    if (cause === "caller") delete this.events.onset;
    const due = step.wait === undefined ? this.since : caused;
    const wait = due + (step.wait ?? step.gap ?? 0) - performance.now();
    if (step.kind === "say") return this.speak(step, wait);
    this.next = setTimeout(
      () => this.act(step),
      step.after === "onset" ? 0 : wait,
    );
  }
  done(step) {
    this.next = undefined;
    this.at++;
    this.since = performance.now();
    note({ step: this.at, kind: step.kind, tool: step.tool });
    if (this.followed) this.follow();
  }
  act(step) {
    // A prompt first interrupts the turn. The call is the answer to it, and
    // the worker takes nothing more from an interrupted turn.
    if (step.interrupted)
      this.socket.frame({ serverContent: { interrupted: true } });
    if (step.kind === "call") {
      const args = this.arguments(step);
      note({ call: step.tool, args });
      this.socket.frame({
        toolCall: {
          functionCalls: [{ id: randomUUID(), name: step.tool, args }],
        },
      });
      this.field = step.field;
    }
    this.socket.end(20);
    this.done(step);
  }
  // The receipt has the end of a speech and how much the caller had received
  // of it. When the audio began is unknown, so it all comes at once and the
  // turn ends at its recorded time.
  speak(step, wait) {
    delete this.events.caller;
    delete this.events.onset;
    const name = step.question ?? (step.until ? "waiting" : "again");
    const pcm = readFileSync(`${speechFolder}/${name}.s16`);
    const first = (step.packets ?? 0) * 960;
    // A longer recorded question ends in silence. A shorter one stopped.
    const audio = Buffer.concat([
      pcm,
      Buffer.alloc(Math.max(0, first - pcm.length)),
    ]);
    note({ say: name, bytes: audio.length, first });
    const send = (bytes) => {
      for (let at = 0; at < bytes.length; at += 9_600) {
        const data = bytes.subarray(at, at + 9_600).toString("base64");
        const inlineData = { mimeType: "audio/pcm;rate=24000", data };
        this.socket.frame({
          serverContent: { modelTurn: { parts: [{ inlineData }] } },
        });
      }
    };
    const stalled = first > 0 && first < pcm.length;
    send(stalled ? audio.subarray(0, first) : audio);
    if (step.until) {
      this.open = step;
      if (this.events.prompt) this.finishSpeech(step);
      return;
    }
    this.next = setTimeout(
      () => {
        if (stalled) send(audio.subarray(first));
        this.finishSpeech(step);
      },
      stalled ? Math.max(wait, first / 48 + 1500) : wait,
    );
  }
  finishSpeech(step) {
    this.open = undefined;
    if (step.until) delete this.events.prompt;
    this.socket.frame({
      serverContent: step.interrupted
        ? { interrupted: true }
        : { generationComplete: true },
    });
    this.socket.end(20);
    this.done(step);
  }
  arguments({ keys, mode, field, state, decision }) {
    const { task, version, candidate } = this.found[field] ?? {};
    const pickup = field === "pickup";
    const road = pickup ? "中山路100號" : "中央路20號";
    const stop = ({ ref, candidate: only }) => ref ?? only;
    const values = {
      mode,
      field,
      decision,
      task_ref: "task_1",
      // Too little to find anything, where the recorded search found nothing.
      description: "桃園市中壢區" + (state === "collecting_clues" ? "" : road),
      clues: { locality: "桃園市中壢區", road_names: [road.slice(0, 3)] },
      location_task_ref: task,
      expected_resolution_version: version,
      candidate_ref: candidate,
      pickup_location_ref: stop(this.found.pickup),
      dropoff_location_ref: stop(this.found.dropoff),
      timing: { mode: "on_demand" },
      passenger_count: 1,
      proposal_ref: this.proposal,
    };
    return Object.fromEntries(keys.map((key) => [key, values[key]]));
  }
  continueAfter(name, response) {
    if (!this.followed) return super.continueAfter(name, response);
    const { outcome, data, error_code } = response;
    note({ result: name, outcome, error_code });
    if (name === "resolve_location" && data?.location_task_ref) {
      const [only] = data.candidates ?? [];
      const found = this.found[this.field];
      found.task = data.location_task_ref;
      found.version = data.resolution_version;
      if (only) found.candidate = only.candidate_ref;
      if (data.location_ref) found.ref = data.location_ref;
    }
    if (name === "prepare_booking") this.proposal ??= data?.proposal_ref;
    this.happened("tool");
  }
  prompted(text) {
    if (!this.followed) return super.prompted(text);
    const [, code] = /^\[([A-Z_]+)\]/.exec(text) ?? [];
    // The recorded call never got this far.
    if (code === "CONFIRMATION_RESULT") {
      this.leave("decided");
      return super.prompted(text);
    }
    note({ prompt: code });
    this.events.prompt = performance.now();
    if (this.open) return this.finishSpeech(this.open);
    this.follow();
  }
}

class RecordedJudgment extends Judgment {
  timers = [];
  // Called while the base class is constructed. A judgment after the recorded
  // ones is the scripted kind.
  listen() {
    this.row = openRecordedCall().judgments[judged++];
    return this.row ? silent : super.listen();
  }
  stop() {
    this.timers.forEach(clearTimeout);
  }
  decide() {
    note({ judgment: judged, recorded: !!this.row });
    if (!this.row) return super.decide();
    const { heard, call } = this.row;
    const later = (wait, act) => this.timers.push(setTimeout(act, wait));
    for (const { wait, text, finished } of heard)
      later(wait, () =>
        this.socket.frame({
          serverContent: { inputTranscription: { text, finished } },
        }),
      );
    if (call)
      later(call.wait, () =>
        this.socket.call("respond_to_confirmation", {
          proposal_ref: this.proposal,
          decision: call.decision,
        }),
      );
  }
}

/** Only the Vertex endpoint is scripted. Loopback sockets stay real. */
export function withScriptedGemini(Socket) {
  return class extends ScriptedSocket {
    constructor(url, options) {
      if (new URL(url).hostname === "127.0.0.1")
        return new Socket(url, options);
      super();
    }
  };
}
