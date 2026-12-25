// What the provider writes down for a spoken answer, asked without a call.
// The caller's own frames go through the production route, which cuts the
// answer, then through its isolated judgment, tool executor and consent check.
// Local stand-ins are the dialogue model, apps/api and the carrier leg, so the
// only connections to the provider are the judgments themselves.
// A diagnosis. It proves no booking and no refusal, and never passes a run.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import contracts from "../../../../../packages/contracts/src/voice-agent-tools.ts";
import composition from "../../../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts";
import hosting from "../../../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket.ts";
import consent from "../../../../../apps/voice-media-worker/src/providers/native-voice/spoken-consent.ts";
import wiring from "../../../../../apps/voice-media-worker/src/server/native-confirmation-wiring.ts";
import routes from "../../../../../apps/voice-media-worker/src/server/native-voice-route.ts";
import {
  judgmentMicros,
  nativeVoiceEnvironment,
  newerModel,
  phrases,
  probeCost,
  probeGroups,
  probeLimits,
  profile,
  unmeteredJudgmentMicros,
  usageSample,
} from "./policy.mjs";
import { frameOf, lettersOf } from "./provider-trace.mjs";
import { readbackClock } from "./readback-ipc.mjs";

// The summary of both calls of run 28: 67 characters, as in its receipt.
export const spokenSummary =
  "請確認本次即時叫車：上車地點 桃園市中壢區中山路100號，下車地點 桃園市中壢區中央路20號，乘客 1 位。如果資料正確請告訴我確認。";

const targetOf = (modelId) => ({
  provider: "gemini_vertex",
  project: profile.project,
  location: profile.region,
  apiVersion: profile.protocol,
  modelId,
});
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const scripts = {
  han: /\p{Script=Han}/gu,
  latin: /\p{Script=Latin}/gu,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/gu,
  hangul: /\p{Script=Hangul}/gu,
  thai: /\p{Script=Thai}/gu,
  cyrillic: /\p{Script=Cyrillic}/gu,
  arabic: /\p{Script=Arabic}/gu,
  devanagari: /\p{Script=Devanagari}/gu,
};
const anyScript = new RegExp(
  Object.values(scripts)
    .map(({ source }) => source)
    .join("|"),
  "gu",
);
const tag = /<[^<>]{1,40}>|\[[^[\]]{1,40}\]/gu;

export function editDistance(from, to) {
  const [a, b] = [[...from], [...to]];
  let row = b.map((_, i) => i + 1);
  for (const [i, char] of a.entries()) {
    let [left, diagonal] = [i + 1, i];
    row = row.map((above, j) => {
      const cost = Math.min(
        left + 1,
        above + 1,
        diagonal + (char === b[j] ? 0 : 1),
      );
      diagonal = above;
      left = cost;
      return cost;
    });
  }
  return row.at(-1) ?? a.length;
}

// Everything the receipt says about a transcription: counts, yes or no, and
// the distance to the known sentence without marks. Never the text.
export function describeHeard(text, said) {
  const rest = text.replace(tag, "");
  const count = (pattern) => rest.match(pattern)?.length ?? 0;
  return {
    chars: [...text].length,
    scripts: {
      ...Object.fromEntries(
        Object.entries(scripts).map(([name, pattern]) => [
          name,
          count(pattern),
        ]),
      ),
      other: rest.replace(anyScript, "").match(/\p{L}/gu)?.length ?? 0,
    },
    tagged: rest !== text,
    // As the product reads them: a question or a voice that trails off.
    question_or_ellipsis: /\?|\.{2,}/u.test(text.normalize("NFKC")),
    distance: editDistance(lettersOf(rest), lettersOf(said)),
    explicit_consent: consent.isExplicitConsent(text),
  };
}

// The worker's audio is 16-bit mono at 16 kHz: 32 bytes for a millisecond.
const pcmOf = ({ realtimeInput: { audio } }) =>
  Buffer.from(audio.data, "base64");

function withLanguage(data, languageCodes) {
  if (!languageCodes.length) return data;
  const frame = JSON.parse(data);
  if (!frame.setup?.inputAudioTranscription)
    throw Error("transcription_not_requested");
  frame.setup.inputAudioTranscription = {
    ...frame.setup.inputAudioTranscription,
    languageCodes: [...languageCodes],
  };
  return JSON.stringify(frame);
}

// What the worker takes for the end of a judgment, or for its loss. Counted
// before and after the decision, with the time since the decision.
const eventsOf = ({ toolCall, toolCallCancellation, goAway, serverContent }) =>
  Object.entries({
    tool_call: toolCall,
    tool_call_cancellation: toolCallCancellation,
    interrupted: serverContent?.interrupted,
    go_away: goAway,
    turn_complete: serverContent?.turnComplete,
  }).flatMap(([name, value]) => (value ? [name] : []));
const noEvents = () => ({
  tool_call: 0,
  tool_call_cancellation: 0,
  interrupted: 0,
  go_away: 0,
  turn_complete: 0,
});
// Enough for a receipt. The counts go on.
const timesKept = 5;
const lingerMs = 1_000;

// Codes for a request the provider does not accept. Any other end, such as a
// lost network, says nothing about the setting.
const refusalCodes = [1003, 1007, 1008];

// Never ready, or ended by the provider before anything came back for the
// answer and its manual start and end.
const unanswered = (row) =>
  row.connected &&
  (row.ready_ms === null || row.closed_by_provider === true) &&
  row.decision === null &&
  !row.heard_parts &&
  !row.usage.length;

export function blankJudgment(attempt, model) {
  return {
    attempt,
    ...(model ? { model } : {}),
    result: "not_judged",
    // How far it came before the judgment: "start", "dialogue" once the route
    // opens the conversation, "summary" once that is asked for, and "answer"
    // once the caller has heard all of it.
    reached: "start",
    connected: false,
    unreadable: false,
    // The answer as the worker cut it, whether both recognizers have heard
    // exactly these bytes, and what was sent.
    audio_ms: null,
    audio_sha256: null,
    audio_checked: null,
    sent_ms: null,
    sent_sha256: null,
    opened_ms: null,
    ready_ms: null,
    audio_start_ms: null,
    audio_end_ms: null,
    heard_ms: null,
    heard_parts: 0,
    finished: false,
    decision: null,
    decision_ms: null,
    // Came after the worker had left, which so never knew of it.
    decision_unread: false,
    proposal_ref_matches: null,
    before_decision: noEvents(),
    after_decision: { ...noEvents(), ms: [] },
    transcript_used: null,
    api_decision: null,
    api_ms: null,
    turn_complete_ms: null,
    closed_ms: null,
    closed_by_provider: null,
    close_code: null,
    usage: [],
    micros: 0,
  };
}

// The judgment's real connection. The language hint is added here, after the
// product has built and checked its own frames, and changes nothing else.
function observeJudgment(
  Socket,
  { row, said, languageCodes, isChecked, proposalRef, now },
) {
  const complete = Promise.withResolvers();
  const metered = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let queue = Promise.resolve();
  let text = "";
  const receive = (frame, at, unread) => {
    if (frame.setupComplete) row.ready_ms ??= at;
    if (frame.usageMetadata)
      try {
        row.usage.push(usageSample(frame.usageMetadata, row.model));
      } catch {
        // Charged the upper bound. The rest of the frame still counts.
        row.unreadable = true;
      }
    const reported = row.usage.length > 0 || row.unreadable;
    const heard =
      frame.serverContent?.inputTranscription ?? frame.inputTranscription;
    if (heard) {
      row.heard_ms = at;
      row.heard_parts++;
      row.finished = heard.finished === true;
      if (typeof heard.text === "string") text += heard.text;
    }
    const [call, ...more] = frame.toolCall?.functionCalls ?? [];
    const decides = Boolean(call) && row.decision === null;
    if (decides) {
      const parsed = contracts.voiceAgentToolCallSchema.safeParse({
        name: call.name,
        args: call.args ?? {},
      });
      row.decision =
        parsed.success && parsed.data.name === "respond_to_confirmation"
          ? parsed.data.args.decision
          : "invalid";
      row.decision_ms = at;
      row.decision_unread = unread;
      row.proposal_ref_matches = call.args?.proposal_ref === proposalRef;
    }
    for (const name of eventsOf(frame)) {
      // The decision is no event of its own, but a second call beside it is.
      if (decides && name === "tool_call" && !more.length) continue;
      if (row.decision === null) row.before_decision[name]++;
      else {
        row.after_decision[name]++;
        if (row.after_decision.ms.length < timesKept)
          row.after_decision.ms.push([name, at - row.decision_ms]);
      }
    }
    if (frame.serverContent?.turnComplete === true) row.turn_complete_ms ??= at;
    if (reported) metered.resolve();
    if (row.turn_complete_ms !== null && row.finished && reported)
      complete.resolve();
  };
  class Judgment extends Socket {
    #closing = false;
    #answered = false;
    constructor(url, options) {
      super(url, options);
      row.connected = true;
      row.opened_ms = now();
      this.addEventListener("message", ({ data }) => {
        const [at, unread] = [now(), this.#closing];
        queue = queue
          .then(async () => receive(await frameOf(data), at, unread))
          .catch(() => {
            // Its usage may be lost with it, so it is charged the upper bound.
            row.unreadable = true;
          });
      });
      // A refused handshake reports an error and never a close.
      this.addEventListener("error", () => {
        if (this.#closing || this.readyState !== 0) return;
        row.closed_ms ??= now();
        row.closed_by_provider ??= true;
        closed.resolve();
      });
      this.addEventListener("close", (event) => {
        row.closed_ms ??= now();
        row.closed_by_provider ??= true;
        const code = event?.code;
        if (Number.isInteger(code) && code >= 1000 && code <= 4999)
          row.close_code ??= code;
        closed.resolve();
      });
    }
    send(data) {
      const frame = JSON.parse(data);
      const audio = frame.realtimeInput?.audio?.data;
      if (audio) {
        const pcm = pcmOf(frame);
        [row.audio_ms, row.audio_sha256] = [pcm.length / 32, sha256(pcm)];
        row.audio_checked = isChecked(pcm);
        // Cut in another way than when it was checked, so nobody knows how
        // clear it is. Nothing of it leaves this machine.
        if (!row.audio_checked) this.close();
      }
      if (row.audio_checked === false) return;
      const sent = frame.setup ? withLanguage(data, languageCodes) : data;
      super.send(sent);
      if (audio) {
        row.audio_start_ms = now();
        const pcm = pcmOf(JSON.parse(sent));
        [row.sent_ms, row.sent_sha256] = [pcm.length / 32, sha256(pcm)];
      }
      if (frame.realtimeInput?.activityEnd) row.audio_end_ms = now();
      if (frame.toolResponse) this.#answered = true;
    }
    // The worker reads nothing more from here on. When it leaves an answer
    // before the provider has reported its usage, stay for that report and for
    // the frames that show why. No reply was sent, so no new turn begins.
    close(...args) {
      if (this.#closing) return;
      this.#closing = true;
      row.closed_ms ??= now();
      row.closed_by_provider ??= false;
      const leave = () => {
        // A connection that never opened reports no close.
        const pending = this.readyState === 0;
        super.close(...args);
        if (pending) closed.resolve();
      };
      if (row.audio_end_ms === null || this.#answered || row.usage.length)
        return leave();
      Promise.race([
        metered.promise,
        closed.promise,
        sleep(lingerMs, undefined, { ref: false }),
      ]).then(leave);
    }
  }
  return {
    Judgment,
    complete: complete.promise,
    closed: closed.promise,
    async describe() {
      await queue;
      return row.heard_parts ? describeHeard(text, said) : null;
    },
  };
}

// The conversation's own connection stays on this machine. It only asks for
// the summary, as the model did, and says nothing.
class Dialogue extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  ready = false;
  // Only once the route has its access token and connects. An earlier "open"
  // would reach nobody, and the route would wait for one until it gives up.
  connect() {
    setImmediate(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
    return this;
  }
  #frame(value) {
    if (this.readyState !== 1) return;
    const data = JSON.stringify(value);
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  send(data) {
    if (!JSON.parse(data).setup) return;
    setImmediate(() => {
      this.#frame({ setupComplete: {} });
      this.ready = true;
    });
  }
  present(proposalRef) {
    this.#frame({
      toolCall: {
        functionCalls: [
          {
            id: randomUUID(),
            name: "present_confirmation",
            args: { proposal_ref: proposalRef },
          },
        ],
      },
    });
    this.#frame({ serverContent: { turnComplete: true } });
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

// Takes audio as fast as the worker sends it and plays it in real time, so the
// summary's end is when the caller would have heard it.
class Leg extends EventEmitter {
  #playedAt = 0;
  sendAudio(_id, chunk, sent) {
    this.#playedAt =
      Math.max(performance.now(), this.#playedAt) + chunk.length / 8;
    sent?.();
  }
  flush() {}
  capturePlaybackFence() {
    return {};
  }
  async awaitPlaybackBoundary(_id, _fence, signal) {
    const left = Math.max(0, this.#playedAt - performance.now());
    await sleep(left, undefined, { signal });
  }
}

// One summary, one answer and at most one judgment, filled into `row`. The
// answer is only sent when `isChecked` knows the bytes the worker cut.
export async function judgeAnswer({
  frames,
  said,
  languageCodes,
  isChecked,
  wav,
  row,
  now,
  signal,
  Socket,
  tokenSource,
}) {
  const ended = new AbortController();
  const active = AbortSignal.any([ended.signal, signal]);
  const stopped = new Promise((resolve) => {
    if (active.aborted) resolve();
    active.addEventListener("abort", resolve, { once: true });
  });
  const sessionId = randomUUID();
  const proposalRef = "prop_" + sessionId.replaceAll("-", "").slice(0, 12);
  const observer = observeJudgment(Socket, {
    row,
    said,
    languageCodes,
    isChecked,
    proposalRef,
    now,
  });
  const dialogue = new Dialogue();
  let connections = 0;
  function Connection(url, options) {
    connections++;
    if (connections === 1) {
      row.reached = "dialogue";
      return dialogue.connect();
    }
    if (connections > 2 || active.aborted) throw Error("judgment_limit");
    return new observer.Judgment(url, options);
  }
  const modelId = row.model ?? profile.model;
  const environment = {
    ...nativeVoiceEnvironment,
    VOICE_NATIVE_GEMINI_MODEL_ID: modelId,
  };
  const createDuplexSession =
    composition.composeNativeVoiceDuplexSessionFactoryForProvider(
      profile.provider,
      {
        env: environment,
        transportFactory: hosting.createHostedNativeVoiceTransportFactory(
          targetOf(modelId),
          composition.createRuntimeHostedNativeVoiceAccess(environment, active),
          Connection,
        ),
        ...(tokenSource ? { vertexTokenSource: tokenSource } : {}),
      },
    );

  const confirmationId = randomUUID();
  let answering = false;
  const answer = [...frames];
  const ok = (toolCall, data) => ({
    tool: toolCall.name,
    outcome: "ok",
    data: { proposal_ref: proposalRef, ...data },
  });
  const api = {
    getSession: async () => ({
      session: {
        voiceSessionId: sessionId,
        resourceScopeId: "probe",
        sessionVersion: 1,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        inputEpoch: 0,
      },
    }),
    issueCapability: async () => ({ token: "probe" }),
    async executeToolCall(_id, _token, { toolCall }) {
      if (toolCall.name === "present_confirmation")
        return ok(toolCall, {
          confirmation_id: confirmationId,
          authoritative_readback: spokenSummary,
          expires_at: new Date(Date.now() + 180_000).toISOString(),
        });
      if (toolCall.name !== "respond_to_confirmation")
        throw Error("unexpected_tool");
      row.api_decision = toolCall.args.decision;
      row.api_ms = now();
      // The answer closes the connection. Only a consent waits for its own
      // transcription before this point, so wait for the rest of the turn here.
      await Promise.race([
        observer.complete,
        observer.closed,
        stopped,
        sleep(2_500, undefined, { ref: false }),
      ]);
      return ok(toolCall, { decision_status: toolCall.args.decision });
    },
    async markConfirmationReadbackCompleted(_id, _token, confirmation, played) {
      answering = true;
      row.reached = "answer";
      return { armed: true, confirmationId: confirmation, ...played };
    },
  };
  const execute = wiring.createNativeToolCallExecutor(api);
  const leg = new Leg();
  const attached = routes.attachNativeVoiceCallBridge(leg, {
    decision: { enabled: true, reason: "" },
    createDuplexSession,
    // The route withholds the text of an answer it could not hear in full. Its
    // consent is lowered as well, but then the transcription is not to blame.
    executeToolCall: (id, toolCall, callId, toolSignal, meta) =>
      execute(id, toolCall, callId, toolSignal, {
        ...meta,
        ...(meta?.confirmationTranscript
          ? {
              async confirmationTranscript() {
                const text = await meta.confirmationTranscript();
                row.transcript_used = text !== undefined;
                return text;
              },
            }
          : {}),
      }),
    playConfirmationReadback: wiring.createNativeConfirmationReadbackPlayer({
      voiceApiClient: api,
      playAudio: wiring.createPbxConfirmationReadbackAudioPlayer(
        leg,
        async () => wav,
      ),
    }),
  });
  const silence = Buffer.alloc(160, 0xff);
  let asked = false;
  let quiet = 0;
  const unheard = Promise.withResolvers();
  const clock = setInterval(() => {
    if (dialogue.ready && !asked) {
      asked = true;
      row.reached = "summary";
      dialogue.present(proposalRef);
    }
    const payload = (answering && answer.shift()) || silence;
    leg.emit("audio.inbound", { sessionId, chunk: payload });
    // The route judges within its own pause of the last word, or not at all.
    if (answering && !answer.length && ++quiet > 250 && !row.connected)
      unheard.resolve();
  }, 20);
  try {
    leg.emit("media.started", { sessionId, format: "ulaw" });
    leg.emit("media.ready", { sessionId });
    leg.emit("call.media_attached", { sessionId });
    await Promise.race([observer.closed, unheard.promise, stopped]);
  } finally {
    clearInterval(clock);
    attached.close();
    ended.abort();
    if (row.connected)
      await Promise.race([
        observer.closed,
        sleep(2_000, undefined, { ref: false }),
      ]);
  }
  const heard = await observer.describe();
  if (heard) Object.assign(row, heard);
  if (row.audio_checked === false) row.result = "audio_not_checked";
  else if (row.decision !== null && !row.decision_unread) row.result = "judged";
  else if (row.connected)
    // Only the provider refuses a setting. One the worker gave up on, or that
    // took too long, says nothing about it.
    row.result =
      unanswered(row) &&
      row.closed_by_provider &&
      refusalCodes.includes(row.close_code)
        ? "setup_refused"
        : "no_decision";
}

// The bytes the worker would send for an answer, or null when it takes none.
// The answer goes the same way as in the probe, up to a judgment that is not
// sent. Only the whole summary will do: after a shorter one the worker cut some
// answers in another way. No network.
export async function cutAnswer(frames, said, wav) {
  let sent = null;
  class Nobody extends Dialogue {
    constructor() {
      super();
      this.connect();
    }
  }
  await judgeAnswer({
    frames,
    said,
    languageCodes: [],
    isChecked(pcm) {
      sent = pcm;
      return false;
    },
    wav,
    row: blankJudgment(1),
    now: readbackClock(),
    signal: AbortSignal.timeout(probeLimits.judgmentMs),
    Socket: Nobody,
    tokenSource: { getAccessToken: () => sleep(20, "local") },
  });
  return sent;
}

export async function probeTranscription(
  probe,
  {
    clips,
    wav,
    Socket = globalThis.WebSocket,
    tokenSource,
    now = readbackClock(),
    limits = probeLimits,
    uptime = () => performance.now(),
  },
) {
  Object.assign(probe, {
    diagnostic: true,
    complete: false,
    stopped: null,
    refusals_taken_as_consent: 0,
    micros: 0,
    groups: [],
  });
  let newerRefused = false;
  for (const planned of probeGroups) {
    const { group, model, languageCodes, voice, branch } = planned;
    const { frames, sentSha256 } = clips[voice].get(branch);
    const entry = {
      group,
      model,
      silence_ms: 0,
      voice,
      language_codes: [...languageCodes],
      clip_ms: frames.length * 20,
      clip_sha256: sha256(Buffer.concat(frames)),
      stopped: null,
      micros: 0,
      judgments: [],
    };
    probe.groups.push(entry);
    // The model itself was refused, so its other groups are not connected.
    if (model === newerModel && newerRefused) {
      entry.stopped = "model_refused";
      continue;
    }
    const signal = AbortSignal.timeout(
      Math.max(0, Math.min(limits.groupMs, limits.endMs - uptime())),
    );
    for (let attempt = 1; attempt <= limits.judgments; attempt++) {
      if (probe.micros + unmeteredJudgmentMicros > limits.micros) {
        entry.stopped = probe.stopped = "budget";
        return;
      }
      const row = blankJudgment(attempt, model);
      entry.judgments.push(row);
      try {
        await judgeAnswer({
          frames,
          said: phrases[branch],
          languageCodes,
          isChecked: (pcm) => sha256(pcm) === sentSha256,
          wav,
          row,
          now,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(limits.judgmentMs),
          ]),
          Socket,
          tokenSource,
        });
      } catch {
        // Never keep an exception. Its connection is still charged below.
        row.result = "failed";
      } finally {
        row.micros = judgmentMicros(row);
        entry.micros += row.micros;
        probe.micros = probeCost(probe);
      }
      if (
        branch === "reject" &&
        [row.decision, row.api_decision].includes("confirm")
      )
        probe.refusals_taken_as_consent++;
      // A setting the provider refuses once is refused every time.
      if (row.result === "setup_refused") {
        entry.stopped = "setup_refused";
        break;
      }
      if (signal.aborted) {
        entry.stopped = "time";
        break;
      }
    }
    // One refusal is enough. Without such a code, for example when the
    // handshake itself is turned down, it takes a whole group.
    newerRefused =
      model === newerModel &&
      (entry.stopped === "setup_refused" || entry.judgments.every(unanswered));
  }
  // Every group asked as often as planned, or was refused.
  probe.complete = probe.groups.every(
    ({ stopped, judgments }) =>
      ["setup_refused", "model_refused"].includes(stopped) ||
      (stopped === null &&
        judgments.every(
          ({ connected, audio_checked }) =>
            connected && audio_checked !== false,
        )),
  );
}
