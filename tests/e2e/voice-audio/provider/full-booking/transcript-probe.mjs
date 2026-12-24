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
import { renderReadback } from "./media.mjs";
import {
  judgmentMicros,
  nativeVoiceEnvironment,
  probeCost,
  probeGroups,
  probeLimits,
  probePhrases,
  profile,
  unmeteredJudgmentMicros,
  usageSample,
} from "./policy.mjs";
import { frameOf, lettersOf } from "./provider-trace.mjs";
import { readbackClock } from "./readback-ipc.mjs";

// The summary of both calls of run 28: 67 characters, as in its receipt.
export const spokenSummary =
  "請確認本次即時叫車：上車地點 桃園市中壢區中山路100號，下車地點 桃園市中壢區中央路20號，乘客 1 位。如果資料正確請告訴我確認。";

const target = Object.freeze({
  provider: "gemini_vertex",
  project: profile.project,
  location: profile.region,
  apiVersion: profile.protocol,
  modelId: profile.model,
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

export function blankJudgment(attempt) {
  return {
    attempt,
    result: "not_judged",
    // How far it came before the judgment: "start", "dialogue" once the route
    // opens the conversation, "summary" once that is asked for, and "answer"
    // once the caller has heard all of it.
    reached: "start",
    connected: false,
    unreadable: false,
    audio_ms: null,
    audio_sha256: null,
    opened_ms: null,
    ready_ms: null,
    audio_start_ms: null,
    audio_end_ms: null,
    heard_ms: null,
    heard_parts: 0,
    finished: false,
    decision: null,
    decision_ms: null,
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
// product has built and checked its own setup, and changes nothing else.
function observeJudgment(Socket, { row, said, languageCodes, now }) {
  const complete = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let queue = Promise.resolve();
  let text = "";
  const receive = (frame, at) => {
    if (frame.setupComplete) row.ready_ms ??= at;
    if (frame.usageMetadata) row.usage.push(usageSample(frame.usageMetadata));
    const heard =
      frame.serverContent?.inputTranscription ?? frame.inputTranscription;
    if (heard) {
      row.heard_ms = at;
      row.heard_parts++;
      row.finished = heard.finished === true;
      if (typeof heard.text === "string") text += heard.text;
    }
    const [call] = frame.toolCall?.functionCalls ?? [];
    if (call && row.decision === null) {
      const parsed = contracts.voiceAgentToolCallSchema.safeParse({
        name: call.name,
        args: call.args ?? {},
      });
      row.decision =
        parsed.success && parsed.data.name === "respond_to_confirmation"
          ? parsed.data.args.decision
          : "invalid";
      row.decision_ms = at;
    }
    if (frame.serverContent?.turnComplete === true) row.turn_complete_ms ??= at;
    if (row.turn_complete_ms !== null && row.finished && row.usage.length)
      complete.resolve();
  };
  class Judgment extends Socket {
    #closedHere = false;
    constructor(url, options) {
      super(url, options);
      row.connected = true;
      row.opened_ms = now();
      this.addEventListener("message", ({ data }) => {
        const at = now();
        queue = queue
          .then(async () => receive(await frameOf(data), at))
          .catch(() => {
            // Its usage may be lost with it, so it is charged the upper bound.
            row.unreadable = true;
          });
      });
      this.addEventListener("close", (event) => {
        row.closed_ms ??= now();
        row.closed_by_provider ??= !this.#closedHere;
        const code = event?.code;
        if (Number.isInteger(code) && code >= 1000 && code <= 4999)
          row.close_code ??= code;
        closed.resolve();
      });
    }
    send(data) {
      const frame = JSON.parse(data);
      super.send(frame.setup ? withLanguage(data, languageCodes) : data);
      const audio = frame.realtimeInput?.audio?.data;
      if (audio) {
        const bytes = Buffer.from(audio, "base64");
        row.audio_start_ms = now();
        row.audio_ms = bytes.length / 32; // 16-bit mono at 16 kHz.
        row.audio_sha256 = sha256(bytes);
      }
      if (frame.realtimeInput?.activityEnd) row.audio_end_ms = now();
    }
    close(...args) {
      this.#closedHere = true;
      super.close(...args);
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

// One summary, one answer and at most one judgment, filled into `row`.
export async function judgeAnswer({
  frames,
  said,
  languageCodes,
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
  const observer = observeJudgment(Socket, { row, said, languageCodes, now });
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
  const environment = { ...nativeVoiceEnvironment };
  const createDuplexSession =
    composition.composeNativeVoiceDuplexSessionFactoryForProvider(
      profile.provider,
      {
        env: environment,
        transportFactory: hosting.createHostedNativeVoiceTransportFactory(
          target,
          composition.createRuntimeHostedNativeVoiceAccess(environment, active),
          Connection,
        ),
        ...(tokenSource ? { vertexTokenSource: tokenSource } : {}),
      },
    );

  const sessionId = randomUUID();
  const proposalRef = "prop_" + sessionId.replaceAll("-", "").slice(0, 12);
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
  if (row.decision !== null) row.result = "judged";
  else if (row.connected)
    // Only the provider refuses a setting. One the worker gave up on, or that
    // took too long, says nothing about it.
    row.result =
      row.ready_ms === null && row.closed_by_provider
        ? "setup_refused"
        : "no_decision";
}

export async function probeTranscription(
  probe,
  {
    clips,
    render = renderReadback,
    Socket = globalThis.WebSocket,
    tokenSource,
    now = readbackClock(),
    limits = probeLimits,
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
  const wav = await render(spokenSummary);
  for (const { group, branch, languageCodes } of probeGroups) {
    const frames = clips.get(branch);
    const entry = {
      group,
      language_codes: [...languageCodes],
      clip_ms: frames.length * 20,
      clip_sha256: sha256(Buffer.concat(frames)),
      stopped: null,
      micros: 0,
      judgments: [],
    };
    probe.groups.push(entry);
    const signal = AbortSignal.timeout(limits.groupMs);
    for (let attempt = 1; attempt <= limits.judgments; attempt++) {
      if (probe.micros + unmeteredJudgmentMicros > limits.micros) {
        entry.stopped = probe.stopped = "budget";
        return;
      }
      const row = blankJudgment(attempt);
      entry.judgments.push(row);
      try {
        await judgeAnswer({
          frames,
          said: probePhrases[branch],
          languageCodes,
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
      if (row.result === "setup_refused" && languageCodes.length) {
        entry.stopped = "setup_refused";
        break;
      }
      if (signal.aborted) {
        entry.stopped = "time";
        break;
      }
    }
  }
  // Every group asked as often as planned, or was refused its own setting.
  probe.complete = probe.groups.every(
    ({ stopped, judgments }) =>
      stopped === "setup_refused" ||
      (stopped === null && judgments.every(({ connected }) => connected)),
  );
}
