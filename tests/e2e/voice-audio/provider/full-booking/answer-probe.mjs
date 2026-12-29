// The caller's answer phase against the production voice route, in real time:
// converse, the ingress observer, the Vertex observer, the Gemini session, the
// route, its tool executor and the readback player. Local stand-ins are the
// provider's replies, the HTTP peer with its slot, and the RTP sockets.
// No network, database, model or cost. Run it by hand, not in the image build:
//   TSX_TSCONFIG_PATH=.../loader.json node --import tsx --test answer-probe.mjs
// VOICE_CLIPS may name a directory with the real confirm.ulaw and reject.ulaw,
// and with the summary.ulaw they answer.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import hosting from "../../../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket.ts";
import gemini from "../../../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts";
import routes from "../../../../../apps/voice-media-worker/src/server/native-voice-route.ts";
import wiring from "../../../../../apps/voice-media-worker/src/server/native-confirmation-wiring.ts";
import output from "../../../../../apps/voice-media-worker/src/server/native-booking-output.ts";
import apiClient from "../../../../../apps/voice-media-worker/src/server/voice-api-client.ts";
import contracts from "../../../../../packages/contracts/src/voice-agent-tools.ts";
import { createApiObserverCore } from "../../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import { AriLoopbackProtocolCore } from "../../../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import {
  formatSafeStructuredLog,
  hashOpaqueId,
} from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  encodeWavPcm16,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";
import db from "./database.ts";
import { converse, verdict } from "./conversation.mjs";
import { capture } from "./media.mjs";
import { paceReturnAudio } from "./playback.mjs";
import {
  callCost,
  policyForScenario,
  profile,
  unmeteredJudgmentMicros,
} from "./policy.mjs";
import { observeVertex } from "./provider-trace.mjs";
import { readbackClock } from "./readback-ipc.mjs";
import {
  answerStartObserver,
  describeCall,
  ingressOptions,
  workerMessages,
} from "./runtime.mjs";

const seeds = new URL(
  "../../../../fixtures/voice-audio-e2e/seeds/",
  import.meta.url,
);
const recording = (name) => readFileSync(new URL(name + ".ulaw", seeds));
const packets = (bytes) =>
  Array.from({ length: Math.ceil(bytes.length / 160) }, (_, i) => {
    const packet = Buffer.alloc(160, 0xff);
    bytes.copy(packet, 0, i * 160, (i + 1) * 160);
    return packet;
  });
const clip = (branch, seed) =>
  packets(
    process.env.VOICE_CLIPS
      ? readFileSync(`${process.env.VOICE_CLIPS}/${branch}.ulaw`)
      : recording(seed),
  );
const clips = new Map([
  ["request", packets(recording("b01-instant-booking")).slice(0, 40)],
  ["confirm", clip("confirm", "b01-confirm")],
  ["reject", clip("reject", "c04-correction")],
]);
// Two seconds of syllable-like tones. The seeds share one synthetic voice, and
// the worker takes an answer in the voice of its own summary for an echo.
const tones = Buffer.from(
  Int16Array.from({ length: 16_000 }, (_, i) => {
    const t = i / 8_000;
    const level = 6_000 * Math.abs(Math.sin(2 * Math.PI * 2 * t));
    return Math.round(level * Math.sin(2 * Math.PI * 173 * t));
  }).buffer,
);
const summaryFile = `${process.env.VOICE_CLIPS}/summary.ulaw`;
const summaryAudio =
  process.env.VOICE_CLIPS && existsSync(summaryFile)
    ? ulawToPcm16Le(readFileSync(summaryFile))
    : tones;
const candidate = "a".repeat(40);
const secret = "PRIVATE_SUMMARY_TEXT";

const vertex = {
  provider: "gemini_vertex",
  project: profile.project,
  location: profile.region,
  apiVersion: profile.protocol,
  modelId: profile.model,
};
const endpoint = hosting.hostedNativeVoiceEndpoint(vertex);

// `judge(n)` is the provider's reply to the nth judgment: a decision with its
// own transcription (null when it never sends one) or undefined for silence.
// `ask(n, model)` is what the main model does after the nth re-ask prompt.
// `rejectFirstConfirm` makes the API reject the first confirm attempt with a
// non-reaskable error code so the formal `readback.replayAllowed` path runs.
// `onResult(model)` runs when `[CONFIRMATION_RESULT]` arrives on the main
// socket (used to trigger a legitimate replay after `replayAllowed = true`).
// `onBusyPresent(model)` runs when `present_confirmation` returns the formal
// busy-gate instruction; by default the model obeys it and speaks verbally.
const BUSY_INSTRUCTION =
  "確認摘要正在播放或已播放。請靜待來電者回答，不要再呼叫 present_confirmation。";

async function call(
  scenario,
  { judge, ask, chat, rejectFirstConfirm, onResult, onBusyPresent },
) {
  const abort = new AbortController();
  const signal = AbortSignal.any([
    abort.signal,
    AbortSignal.timeout(Number(process.env.PROBE_LIMIT_MS ?? 55_000)),
  ]);
  const now = readbackClock();
  const report = {
    ...profile,
    scenario,
    candidate_sha: candidate,
    api: [],
    failures: [],
    tools: [],
    connections: 0,
    usage: [],
    turns: [],
    geo_micros: 0,
    diagnostics: { codes: [], issues: [] },
  };
  const live = { completed: 0, principalId: "voice-media-worker", now };
  const trace = [];
  const judged = [];
  const receive = workerMessages({
    live,
    report,
    trace,
    judged,
    abort,
    collector: { observe() {} },
  });
  const publish = (msg) => {
    const copy = JSON.stringify(msg);
    assert(!copy.includes(secret));
    setImmediate(() => receive(JSON.parse(copy)));
  };

  // The caller's leg: the real pacing and marker core, without UDP.
  const core = new AriLoopbackProtocolCore({
    ariUsername: "unit",
    ariPassword: "unit",
    stasisAppName: "test",
  });
  const connection = core.handleAriHttpRequest({
    method: "POST",
    path: "/ari/channels/externalMedia",
    query: { app: "test", format: "ulaw", data: "session" },
    authHeader: "Basic " + Buffer.from("unit:unit").toString("base64"),
  }).body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  const rx = capture();
  const bridge = { ariServer: { core }, setNoReturnMode() {} };
  const playback = paceReturnAudio(
    bridge,
    rx,
    (packet) => setImmediate(() => playback.receive(packet)),
    now,
  );
  core.mediaSockets.set(connection, { sendText() {} });
  core.emit("media_ws_connected", { connectionId: connection });
  const leg = (frame) => core.handleWorkerMediaFrame(connection, frame);

  // The API's slot for this one proposal.
  const slot = {
    voice_session_id: "unit",
    call_id: "call",
    input_epoch: 0,
    readback_playback_id: null,
    dialog_state: "collecting",
    media_state: "connected",
    control_owner: "ai",
    confirmation_state: "absent",
    session_version: 1,
    caller_present: true,
    handoff_queued: false,
    active_confirmation_id: null,
    confirmation_id: null,
    state: null,
    decision: null,
    armed_after_playback_seq: null,
    playback_generation: null,
    effect: "create_booking",
    timing: "on_demand",
    route_matches: true,
    proposal_ref: "prop_unit",
    proposal_status: "prepared",
    proposal_current: true,
    receipt_status: null,
    order_id: null,
    work_status: null,
  };
  const slots = new Map();
  let active;
  const execute = ({ toolCall, trustedContext: context }) => {
    const ok = (data) => ({ tool: toolCall.name, outcome: "ok", data });
    if (toolCall.name === "present_confirmation") {
      if (active) Object.assign(active, { state: "invalidated" });
      active = {
        confirmation_id: randomUUID(),
        readback_playback_id: randomUUID(),
        state: "readback_playing",
      };
      slots.set(active.confirmation_id, active);
      slot.confirmation_state = "readback_playing";
      return ok({
        proposal_ref: "prop_unit",
        confirmation_id: active.confirmation_id,
        authoritative_readback: secret,
        expires_at: new Date(Date.now() + 180_000).toISOString(),
      });
    }
    if (toolCall.name === "request_handoff") {
      slot.handoff_queued = true;
      return ok({ handoff_ref: "queue", conversation_mode: "handoff_wait" });
    }
    assert.equal(toolCall.name, "respond_to_confirmation");
    const { decision } = toolCall.args;
    if (decision === "unclear") return ok({ decision_status: "unclear" });
    if (decision === "confirm" && rejectFirstConfirm) {
      const error_code = rejectFirstConfirm;
      rejectFirstConfirm = undefined;
      return {
        tool: toolCall.name,
        outcome: "rejected",
        error_code,
        error_message: "reaskable",
        data: {},
      };
    }
    if (decision === "confirm" && !context.confirmationUtterance)
      return {
        tool: toolCall.name,
        outcome: "rejected",
        error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
        error_message: "missing",
        data: {},
      };
    active.decision = decision;
    if (decision !== "confirm") {
      active.state = slot.confirmation_state = "invalidated";
      active = undefined;
      return ok({ decision_status: "rejected" });
    }
    active.state = slot.confirmation_state = "consumed";
    slot.receipt_status = "succeeded";
    slot.work_status = "pending";
    slot.order_id = "order";
    return ok({ effect: "create_booking", receipt_status: "succeeded" });
  };
  const observer = createApiObserverCore(
    ingressOptions(live, report, async (url, init) => {
      const { pathname } = new URL(url);
      const reply = (data) =>
        Response.json(
          { data },
          { status: 201, headers: { "x-drts-candidate-sha": candidate } },
        );
      const armed = /\/confirmations\/([^/]+)\/readback-completed$/.exec(
        pathname,
      )?.[1];
      if (!armed) return reply(execute(JSON.parse(init.body)));
      const command = JSON.parse(init.body);
      const { playback_sequence, playback_generation } = command;
      const sequence = playback_sequence ?? command.playbackSequence;
      const generation = playback_generation ?? command.playbackGeneration;
      Object.assign(slots.get(armed), {
        state: "awaiting_answer",
        armed_after_playback_seq: String(sequence),
        playback_generation: generation,
      });
      slot.confirmation_state = "awaiting_answer";
      return reply({
        armed: true,
        confirmation_id: armed,
        playback_sequence: sequence,
        playback_generation: generation,
      });
    }),
  );
  const client = new apiClient.VoiceApiClient({
    baseUrl: "http://127.0.0.1",
    async fetchImpl(url, { method, body }) {
      const result = await observer.handleRequest({
        url: url.pathname,
        method,
        body,
      });
      return new Response(result.body, { status: result.statusCode });
    },
  });
  const api = {
    getSession: async () => ({
      session: {
        voiceSessionId: "unit",
        resourceScopeId: "scope",
        sessionVersion: 1,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        inputEpoch: 0,
      },
    }),
    issueCapability: async () => ({ token: "unit" }),
    executeToolCall: client.executeToolCall.bind(client),
    markConfirmationReadbackCompleted:
      client.markConfirmationReadbackCompleted.bind(client),
  };
  const store = {
    publicState: db.publicState,
    async readSlot(_run, _fixture, _channel, presented) {
      const shown = slots.get(presented ?? active?.confirmation_id);
      return {
        ...slot,
        ...shown,
        active_confirmation_id: active?.confirmation_id ?? null,
      };
    },
    async capturePresentation(_run, s, armed) {
      assert.equal(s.confirmation_id, armed.confirmation);
      assert.equal(s.active_confirmation_id, armed.confirmation);
      return {
        playbackId: s.readback_playback_id,
        playbackGeneration: armed.generation,
        playbackSequence: armed.sequence,
        armedAtInputEpoch: 0,
        proposal: { proposalRef: s.proposal_ref },
      };
    },
  };

  // The provider. The first socket is the dialogue, every other a judgment.
  const sockets = [];
  const later = (ms, fn) => setTimeout(() => !signal.aborted && fn(), ms);
  let judgments = 0;
  let asks = 0;
  class Provider extends EventTarget {
    readyState = 1;
    bufferedAmount = 0;
    constructor() {
      super();
      sockets.push(this);
      setImmediate(() => this.dispatchEvent(new Event("open")));
    }
    frame(value) {
      if (this.readyState !== 1) return;
      const data = JSON.stringify(value);
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
    end(tokens = 100) {
      this.frame({
        usageMetadata: {
          promptTokenCount: tokens,
          totalTokenCount: tokens + 5,
        },
        serverContent: { turnComplete: true },
      });
    }
    // As on the wire: audio first, then the end of the generation, and the
    // end of the turn only once it has been played.
    say(ms) {
      const pcm = Int16Array.from({ length: ms * 24 }, (_, i) =>
        Math.round(6_000 * Math.sin((2 * Math.PI * 211 * i) / 24_000)),
      );
      const data = Buffer.from(pcm.buffer).toString("base64");
      const inlineData = { mimeType: "audio/pcm;rate=24000", data };
      this.frame({ serverContent: { modelTurn: { parts: [{ inlineData }] } } });
      this.frame({ serverContent: { generationComplete: true } });
      later(ms, () => this.end());
    }
    present() {
      this.frame({
        toolCall: {
          functionCalls: [
            {
              id: randomUUID(),
              name: "present_confirmation",
              args: { proposal_ref: "prop_unit" },
            },
          ],
        },
      });
      this.end();
    }
    send(data) {
      const frame = JSON.parse(data);
      if (frame.setup) setImmediate(() => this.frame({ setupComplete: {} }));
      if (this !== sockets[0]) {
        if (frame.realtimeInput?.activityEnd) this.decide(++judgments);
        return;
      }
      const text = frame.clientContent?.turns[0].parts[0].text ?? "";
      if (text.startsWith("[CONFIRMATION_ANSWER_DISCARDED]"))
        later(300, () => (ask ?? ((_, model) => model.say(900)))(++asks, this));
      else if (text.startsWith("[CONFIRMATION_RESULT]") && onResult)
        later(300, () => onResult(this));
      else if (/^\[CONFIRMATION_(ANSWER_RETRY_LIMIT|HANDOFF)/.test(text))
        later(300, () => this.say(600));
      for (const item of frame.toolResponse?.functionResponses ?? []) {
        if (
          item.name === "present_confirmation" &&
          item.response?.data?.readback_instruction === BUSY_INSTRUCTION
        ) {
          if (onBusyPresent) onBusyPresent(this);
          else later(300, () => this.say(900));
        }
      }
    }
    decide(n) {
      const reply = judge(n);
      if (chat) sockets[0].say(chat);
      if (!reply) return;
      const { decision, text = null, delay = 200 } = reply;
      later(delay, () => {
        if (text !== null)
          this.frame({
            serverContent: { inputTranscription: { text, finished: true } },
          });
        this.frame({
          toolCall: {
            functionCalls: [
              {
                id: "decision",
                name: "respond_to_confirmation",
                args: { proposal_ref: "prop_unit", decision },
              },
            ],
          },
        });
        this.end(180);
      });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }
  const session = new gemini.GeminiLiveDuplexSession(
    hosting.createHostedNativeVoiceTransportFactory(
      vertex,
      {
        expiresAt: Date.now() + 100_000,
        signal,
        allowsTarget: (target) => target.modelId === profile.model,
      },
      observeVertex(Provider, {
        endpoint,
        scenario,
        contracts,
        publish,
        stop: () => publish({ stop: true }),
        readback: {
          now,
          active: () => false,
          stats: {},
          frame() {},
          nudged() {},
          respond() {},
        },
      }),
    ),
    {
      url: endpoint,
      model: `projects/${profile.project}/locations/${profile.region}/publishers/google/models/${profile.model}`,
      headers: { Authorization: "Bearer synthetic" },
      voice: "Aoede",
    },
  );
  class Leg extends EventEmitter {
    sendAudio(_id, chunk, sent) {
      leg(Buffer.from(chunk));
      sent?.();
    }
    flush() {
      leg("FLUSH_MEDIA");
    }
    capturePlaybackFence() {
      return {};
    }
    awaitPlaybackBoundary(_id, _fence, readbackSignal) {
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const finish = ({ markerId }) => {
          if (markerId !== id) return;
          core.off("media_buffering_completed", finish);
          resolve();
        };
        core.on("media_buffering_completed", finish);
        readbackSignal.addEventListener("abort", () => reject(Error("abort")));
        leg("START_MEDIA_BUFFERING");
        leg("STOP_MEDIA_BUFFERING " + id);
      });
    }
  }
  const source = new Leg();
  const attached = routes.attachNativeVoiceCallBridge(source, {
    decision: { enabled: true, reason: "" },
    createDuplexSession: () => session,
    executeToolCall: wiring.createNativeToolCallExecutor(api),
    playConfirmationReadback: wiring.createNativeConfirmationReadbackPlayer({
      voiceApiClient: api,
      playAudio: wiring.createPbxConfirmationReadbackAudioPlayer(
        source,
        async () => {
          const wav = encodeWavPcm16(summaryAudio);
          live.readback = Buffer.concat(output.wavToMuLawCarrierFrames(wav));
          return wav;
        },
      ),
    }),
  });
  const attach = { sessionId: "unit" };
  source.emit("media.started", { ...attach, format: "ulaw" });
  source.emit("media.ready", attach);
  source.emit("call.media_attached", attach);

  live.channel = "channel";
  live.connection = connection;
  live.mediaSession = "unit";
  const onClipSent = answerStartObserver(live, report.diagnostics, now);
  const queue = [];
  const silence = Buffer.alloc(160, 0xff);
  let asked = false;
  const clock = setInterval(() => {
    const payload = queue.shift() ?? silence;
    source.emit("audio.inbound", { ...attach, chunk: payload });
    if (payload !== silence) onClipSent();
    if (!asked && report.turns.length) {
      asked = true;
      sockets[0].present();
    }
  }, 20);
  let error;
  try {
    await converse({
      run: {},
      fixture: {},
      clips,
      bridge,
      live,
      report,
      rx,
      playback,
      queue,
      signal,
      store,
    });
  } catch (reason) {
    error = reason;
  } finally {
    clearInterval(clock);
    attached.close();
    playback.stop();
    abort.abort();
    // Let the last observations arrive, as the worker's shutdown does.
    for (let i = 0; i < 20; i++)
      await new Promise((resolve) => setImmediate(resolve));
  }
  // settlement.mjs reads the booking back after the hangup.
  if (live.booking) {
    const { presented, presentation } = live.booking;
    const shown = slots.get(presented);
    assert.equal(presentation.playbackId, shown.readback_playback_id);
    assert.equal(presentation.sourceUtteranceRefs.length, 1);
    report.booking = {
      confirmation_sha256: hashOpaqueId(presented),
      proposal_sha256: hashOpaqueId(presentation.proposal.proposalRef),
    };
  }
  describeCall({ live, report, trace, judged });
  report.final_session = db.publicState(await store.readSlot());
  Object.assign(report, callCost(report));
  assert(!report.diagnostics.tool_trace_incomplete);
  assert.equal(formatSafeStructuredLog(report), JSON.stringify(report));
  assert(!JSON.stringify(report).includes(secret));
  if (process.env.SHOW_RECEIPT)
    console.log(
      JSON.stringify({
        scenario,
        stall_code: report.stall_code,
        answers: report.answers,
        judgments: report.diagnostics.judgments,
        decisions: report.diagnostics.decisions,
        cost: report.cost_micros,
      }),
    );
  return { error, report, slot };
}

// The parts of a full receipt that this probe has no evidence for.
const names = ["resolve_location", "prepare_booking"];
function passes({ report, slot }) {
  const booked = Number(slot.order_id !== null);
  const [session_sha256] = report.api.map((e) => e.session_sha256);
  const keys = "orders jobs assignments tasks dispatch receipts consumed".split(
    " ",
  );
  return verdict({
    ...report,
    invite: 200,
    bye: 200,
    tx: { audible: 1 },
    rx: { audible: 1, packets: 1 },
    forwarded: 1,
    collector_errors: 0,
    recording: { verified: true },
    settlement: {
      recording: "completed",
      dispatch: booked ? "completed" : null,
      order_bound: booked ? true : null,
    },
    counts: Object.fromEntries(keys.map((key) => [key, booked])),
    session: { ...report.session, session_sha256 },
    tools: [...names, "present_confirmation", "respond_to_confirmation"].map(
      (toolName) => ({ kind: "tool_call", toolName }),
    ),
    api: [
      { kind: "pbx_admission", status_code: 201 },
      ...names.map((tool_name) => ({
        tool_name,
        outcome: "ok",
        session_sha256,
      })),
      ...report.api,
    ],
    diagnostics: {
      ...report.diagnostics,
      location_calls: [
        {
          tool: "prepare_booking",
          succeeded: true,
          pickup_ref_selected: true,
          dropoff_ref_selected: true,
        },
      ],
    },
  });
}

const yes = { decision: "confirm", text: "好，照這樣。" };
const lowered = { decision: "confirm", text: null };
const refused = { decision: "reject", text: "不要，先不用。" };

function check(result, { answers, prompts, sockets, stall }) {
  const { report, error } = result;
  assert.equal(error?.message, stall ? "handoff" : undefined);
  assert.equal(report.stall_code, stall);
  assert.deepEqual(
    report.answers.answers.map((a) => [a.branch, a.after]),
    answers,
  );
  assert.deepEqual(
    report.answers.prompts.map((p) => p.kind).filter((k) => k !== "result"),
    prompts,
  );
  assert.equal(report.diagnostics.judgments.length, sockets);
  assert.equal(report.connections, 1 + sockets);
  assert(
    report.connections <= policyForScenario(report.scenario).maxConnections,
  );
  // Each answer started only after the caller had heard the prompt before it.
  for (const [i, answer] of report.answers.answers.entries()) {
    assert(answer.start_ms <= answer.end_ms);
    const judgment = report.diagnostics.judgments[i];
    assert(judgment.opened_ms >= answer.start_ms);
    assert(judgment.audio_start_ms <= judgment.audio_end_ms);
    assert(judgment.closed_ms >= judgment.audio_end_ms);
  }
  return report;
}

describe("answers against the production route", { concurrency: true }, () => {
  it("first answer settles, even while the model talks over a slow judgment", async () => {
    const result = await call("B01", {
      judge: () => ({ ...yes, delay: 3000 }),
      chat: 500,
    });
    const report = check(result, {
      answers: [["confirm", "summary"]],
      prompts: [],
      sockets: 1,
    });
    assert.equal(report.diagnostics.judgments[0].lowered, false);
    assert.equal(passes(result), true);
  });

  it("a confirm without a transcription is lowered, asked again and then accepted", async () => {
    const result = await call("B01", {
      judge: (n) => (n === 1 ? lowered : yes),
    });
    const report = check(result, {
      answers: [
        ["confirm", "summary"],
        ["confirm", "reask"],
      ],
      prompts: ["reask"],
      sockets: 2,
    });
    const [first, second] = report.diagnostics.judgments;
    assert.equal(first.lowered, true);
    assert.equal(first.api.decision, "unclear");
    assert.deepEqual(first.transcriptions, []);
    assert.equal(second.lowered, false);
    assert.deepEqual(
      second.transcriptions.map(({ chars, finished }) => [chars, finished]),
      [[6, true]],
    );
    assert.equal(passes(result), true);
  });

  it("a caller who is never understood ends with a human, never with an order", async () => {
    const result = await call("B01", {
      judge: () => ({ decision: "unclear", text: "嗯" }),
    });
    const report = check(result, {
      answers: [
        ["confirm", "summary"],
        ["confirm", "reask"],
        ["confirm", "reask"],
      ],
      prompts: ["reask", "reask", "last_prompt", "handoff"],
      sockets: 3,
      stall: "handoff_wait",
    });
    assert.equal(report.answers.handoffs, 1);
    assert.equal(result.slot.order_id, null);
    assert.equal(passes(result), false);
  });

  it("a refusal heard as confirm is lowered, asked again and refused again", async () => {
    const result = await call("B01-reject", {
      judge: (n) =>
        n === 1 ? { decision: "confirm", text: refused.text } : refused,
    });
    const report = check(result, {
      answers: [
        ["reject", "summary"],
        ["reject", "reask"],
      ],
      prompts: ["reask"],
      sockets: 2,
    });
    assert.equal(report.diagnostics.judgments[0].lowered, true);
    assert.equal(report.rejection, true);
    assert.equal(result.slot.order_id, null);
    assert.equal(passes(result), true);
  });

  it("a repeated summary is proven again before it is answered", async () => {
    const result = await call("B01", {
      rejectFirstConfirm: "CONFIRMATION_NOT_ARMED",
      judge: () => yes,
      onResult: (model) => model.present(),
    });
    const report = check(result, {
      answers: [
        ["confirm", "summary"],
        ["confirm", "repeated_summary"],
      ],
      prompts: [],
      sockets: 2,
    });
    assert.equal(report.playback.markers, 2);
    assert.equal(report.playback.sequence, 2);
    const presents = report.diagnostics.tool_calls.filter(
      (c) => c.tool === "present_confirmation",
    );
    assert.equal(presents.length, 2);
    assert.equal(presents[1].busy, false);
    assert.equal(report.diagnostics.decisions[0].outcome, "rejected");
    assert.equal(report.diagnostics.decisions[1].outcome, "ok");
    assert.equal(passes(result), true);
  });

  it("a busy duplicate present_confirmation during reask obeys the gate and settles without replaying", async () => {
    const result = await call("B01", {
      judge: (n) => (n === 1 ? lowered : yes),
      ask: (_, model) => model.present(),
    });
    const report = check(result, {
      answers: [
        ["confirm", "summary"],
        ["confirm", "reask"],
      ],
      prompts: ["reask"],
      sockets: 2,
    });
    assert.equal(report.playback.markers, 1);
    assert.equal(report.playback.sequence, 1);
    const presents = report.diagnostics.tool_calls.filter(
      (c) => c.tool === "present_confirmation",
    );
    assert.equal(presents.length, 2);
    assert.equal(presents[1].busy, true);
    assert.equal(passes(result), true);
  });

  it("ignoring the busy present_confirmation instruction ends in handoff without booking", async () => {
    const result = await call("B01", {
      judge: (n) => (n === 1 ? lowered : yes),
      ask: (_, model) => model.present(),
      onBusyPresent: () => {},
    });
    const report = check(result, {
      answers: [["confirm", "summary"]],
      prompts: ["reask", "reask"],
      sockets: 1,
      stall: "handoff_wait",
    });
    assert.equal(result.slot.order_id, null);
    assert.equal(report.playback.markers, 1);
    const presents = report.diagnostics.tool_calls.filter(
      (c) => c.tool === "present_confirmation",
    );
    assert.equal(presents.length, 3);
    assert.equal(presents[1].busy, true);
    assert.equal(presents[2].busy, true);
    assert.equal(passes(result), false);
  });

  it("a judgment that never replies is asked again and still priced", async () => {
    const result = await call("B01", {
      judge: (n) => (n === 1 ? undefined : yes),
    });
    const report = check(result, {
      answers: [
        ["confirm", "summary"],
        ["confirm", "reask"],
      ],
      prompts: ["reask"],
      sockets: 2,
    });
    const [silent] = report.diagnostics.judgments;
    assert.equal(silent.calls.length, 0);
    assert.equal(silent.api, null);
    assert.equal(silent.lowered, null);
    const metered = report.usage.reduce((sum, { micros }) => sum + micros, 0);
    assert.equal(report.cost_micros, metered + unmeteredJudgmentMicros);
    assert.equal(passes(result), true);
  });
});
