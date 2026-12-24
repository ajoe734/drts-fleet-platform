// A scripted Gemini Live peer on the wire format of the Vertex endpoint. It
// hears the caller with the same offline recognizer as the harness, so what
// it does depends on the audio that really arrived. It never sees which
// scenario is running. It says nothing about how the real model behaves.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { eventsFile, speech, speechFolder } from "./shared.mjs";

const RATE = 16_000;
const FRAME_BYTES = (RATE / 50) * 2;
const LOUD = 400;
const SPEECH_FRAMES = 5;
const SILENCE_FRAMES = 40;
const listener = new URL("../listen.py", import.meta.url).pathname;

const note = (entry) =>
  appendFileSync(
    eventsFile,
    JSON.stringify({ at: Date.now(), ...entry }) + "\n",
  );

// The Worker doubles the caller's 8 kHz. Every second sample is original.
function transcribe(pcm) {
  const samples = new Int16Array(pcm.length >> 2);
  for (let i = 0; i < samples.length; i++)
    samples[i] = pcm.readInt16LE(i * 4 + 2);
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/opt/asr/bin/python",
      [listener],
      { timeout: 8_000 },
      (error, text) =>
        error ? reject(error) : resolve(text.replace(/\s+/gu, "")),
    );
    child.stdin.end(Buffer.from(samples.buffer));
  });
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
          ? new Judgment(this, message.setup)
          : new Dialogue(this);
      note({ setup: this.role.constructor.name, tools: tools.length });
      return this.frame({ setupComplete: {} });
    }
    this.role.receive(message);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.role?.stop?.();
    setImmediate(() => this.dispatchEvent(new Event("close")));
  }
}

// One answer, its transcription and one decision.
class Judgment {
  constructor(socket, setup) {
    this.socket = socket;
    this.audio = [];
    const [{ text }] = setup.systemInstruction.parts;
    this.proposal = JSON.parse(text.split("\n").at(-1)).proposal_ref;
  }
  receive({ realtimeInput: input }) {
    if (input?.audio) this.audio.push(Buffer.from(input.audio.data, "base64"));
    if (input?.activityEnd) void this.decide();
  }
  async decide() {
    const audio = Buffer.concat(this.audio);
    const text = await transcribe(audio).catch(() => "");
    // The offline recognizer can write 不 as 部.
    const decision = /[不部][要用]/.test(text)
      ? "reject"
      : /照[這这][樣样]/.test(text)
        ? "confirm"
        : "unclear";
    note({ judged: decision, heard: text, ms: audio.length / 32 });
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
  }
  stop() {
    clearTimeout(this.playing);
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
      this.utterance.push(Buffer.from(frame));
      if (!this.speaking && this.speech === SPEECH_FRAMES) {
        this.speaking = true;
        if (this.playing) {
          this.stop();
          this.playing = undefined;
          this.socket.frame({ serverContent: { interrupted: true } });
          this.socket.end(0);
        }
      } else if (!this.speaking) this.utterance = this.utterance.slice(-25);
      else if (this.silence === SILENCE_FRAMES) {
        this.speaking = false;
        const heard = Buffer.concat(this.utterance);
        this.utterance = [];
        void this.understand(heard);
      }
    }
  }
  async understand(audio) {
    const text = await transcribe(audio).catch(() => "");
    note({ heard: text });
    // The answer to the summary belongs to its own connection.
    if (this.presented) return;
    if (/中山路/.test(text)) this.stops.pickup.heard = true;
    if (/中央路/.test(text)) this.stops.dropoff.heard = true;
    this.proceed();
  }
  proceed() {
    for (const [field, stop] of Object.entries(this.stops)) {
      if (!stop.heard) return this.say(field);
      if (!stop.ref) return this.search(field);
    }
    if (!this.proposal)
      return this.socket.call("prepare_booking", {
        pickup_location_ref: this.stops.pickup.ref,
        dropoff_location_ref: this.stops.dropoff.ref,
        timing: { mode: "on_demand" },
        passenger_count: 1,
      });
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
    note({ result: name, outcome, error_code });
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
    } else if (name === "prepare_booking" && outcome === "ok") {
      this.proposal = data.proposal_ref;
      this.proceed();
    }
  }
  prompted(text) {
    const [, code] = /^\[([A-Z_]+)\]/.exec(text) ?? [];
    note({ prompt: code });
    if (code === "CONFIRMATION_RESULT") {
      const result = JSON.parse(text.slice(text.indexOf("{")));
      note({ settled: result.outcome, status: result.data?.decision_status });
      this.say(
        /reject/.test(result.data?.decision_status) ? "declined" : "booked",
      );
    } else if (code === "CONFIRMATION_ANSWER_DISCARDED") this.say("again");
    else if (this.presented) this.say("waiting");
    else this.proceed();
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
