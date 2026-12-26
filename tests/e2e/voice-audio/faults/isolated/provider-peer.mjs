// A scripted provider on a loopback WebSocket. It speaks the OpenAI Realtime
// events that the formal Worker parses, and takes one caller through a booking:
// two addresses, a proposal, the readback, the answer. It runs outside the
// Worker, so a fault can cut its TCP connection for real.
//
// What it does depends on the audio that arrived. An utterance is only known if
// its bytes are those of a corpus clip. It says nothing about a real provider.

import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { upgradeLoopbackWebSocket } from "../../../../../tools/voice-d2-live-provider/loopback-ws.mjs";
import {
  computeUlawRms,
  linear16SampleToUlaw,
  ulawSampleToLinear16,
} from "../../sip-to-llm-sim/audio-synth.mjs";

const RATE = 8000;
const FRAME = 160; // 20 ms of G.711.
const LOUD_RMS = 400 / 32768; // Of full scale, as computeUlawRms returns it.
const SPEECH_FRAMES = 5;
const SILENCE_FRAMES = 40;
// One lost or late packet must not turn a clip into another one.
const KNOWN_SHARE = 0.6;
const SAMPLED_EVERY = 4;

/** What it can say, by the length in ms. */
const PROMPTS = {
  readback: 2000,
  again: 1500,
  booked: 4000,
  restored: 2500,
  other: 3000,
};

/**
 * Noise stands for speech. The `nth` use of a prompt always sounds the same and
 * like nothing else, so a capture shows which response the caller heard.
 */
export function voice(prompt, nth = 1) {
  const outputLength = (PROMPTS[prompt] * RATE) / 1000;
  return createHash("shake256", { outputLength })
    .update(`${prompt}:${nth}`)
    .digest()
    .map((byte) => linear16SampleToUlaw((byte - 128) * 40));
}

/** What a bad line returns of it: its first 400 ms at half the level. */
export const echoOf = (audio) =>
  audio
    .subarray(0, 20 * FRAME)
    .map((byte) =>
      linear16SampleToUlaw(Math.round(ulawSampleToLinear16(byte) / 2)),
    );

// 0x7f and 0xff both decode to zero, and an encoder may write either.
export const canonical = (ulaw) =>
  Buffer.from(ulaw.map((b) => (b === 0x7f ? 255 : b)));
const loud = (frame) => computeUlawRms(frame) >= LOUD_RMS;

/**
 * Finds which clip the audio is. `heard` is the share of the clip's loud frames
 * that arrived unchanged, at any offset. An unknown sound matches none.
 */
export function createRecogniser(clips) {
  const known = clips.map(({ id, text, ulaw }) => {
    const bytes = canonical(ulaw);
    const samples = [];
    for (let at = 0; at + FRAME <= bytes.length; at += FRAME * SAMPLED_EVERY) {
      const frame = bytes.subarray(at, at + FRAME);
      if (loud(frame)) samples.push(frame);
    }
    if (!samples.length) throw new Error("A clip has no speech");
    return { id, text, samples };
  });
  return (audio) => {
    const bytes = canonical(audio);
    const [best] = known
      .map(({ id, text, samples }) => ({
        id,
        text,
        heard:
          samples.filter((sample) => bytes.includes(sample)).length /
          samples.length,
      }))
      .sort((a, b) => b.heard - a.heard);
    return best.heard >= KNOWN_SHARE ? best : { id: null, heard: best.heard };
  };
}

/** One WebSocket. What it is for shows only in what the Worker sends on it. */
class Session {
  role = "idle";
  closed = false;
  sessionId = `sess_${randomUUID()}`;
  eventIds = [];
  calls = [];
  audio = [];
  #sequence = 0;

  constructor(connection, peer) {
    this.connection = connection;
    this.peer = peer;
    connection.on("message", (text) => this.receive(JSON.parse(text)));
    connection.on("close", () => this.end());
    connection.socket.on("close", () => this.end());
    this.send({
      type: "session.created",
      session: { id: this.sessionId, type: "realtime" },
    });
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    this.dialogue?.stop();
    this.peer.note("closed", this);
  }

  send(event) {
    if (this.closed) return;
    const event_id = `event_${this.sessionId}_${++this.#sequence}`;
    this.eventIds.push(event_id);
    this.connection.sendText(JSON.stringify({ event_id, ...event }));
  }

  /** One response. `body` gets its ID and returns the finished output items. */
  respond(metadata, body) {
    const response = {
      id: `resp_${randomUUID()}`,
      ...(metadata ? { metadata } : {}),
    };
    this.send({
      type: "response.created",
      response: { ...response, status: "in_progress" },
    });
    const output = body(response.id);
    this.send({
      type: "response.done",
      response: { ...response, status: "completed", output },
    });
  }

  call(name, args, metadata) {
    this.respond(metadata, (response_id) => {
      const call_id = `call_${randomUUID()}`;
      const item_id = `item_${randomUUID()}`;
      const text = JSON.stringify(args);
      const ids = { response_id, item_id, output_index: 0, call_id };
      const half = Math.ceil(text.length / 2);
      for (const delta of [text.slice(0, half), text.slice(half)])
        this.send({
          type: "response.function_call_arguments.delta",
          ...ids,
          delta,
        });
      const done = {
        type: "response.function_call_arguments.done",
        ...ids,
        name,
        arguments: text,
      };
      const call = { name, args, done };
      this.calls.push(call);
      this.send(done);
      this.peer.note("called", this, { call });
      return [
        { id: item_id, type: "function_call", call_id, name, arguments: text },
      ];
    });
  }

  /** What a connection that was cut off could still deliver: an old call. */
  replay({ name, done }) {
    this.peer.note("replayed", this, { call: { name, done } });
    this.send({
      type: "response.created",
      response: { id: done.response_id, status: "in_progress" },
    });
    this.send(done);
  }

  say(prompt, metadata) {
    const { said } = this.peer;
    const nth = (said[prompt] = (said[prompt] ?? 0) + 1);
    const audio = voice(prompt, nth);
    this.respond(metadata, (response_id) => {
      const spoken = { prompt, nth, responseId: response_id, audio };
      this.peer.note("spoke", this, spoken);
      const part = {
        response_id,
        item_id: `item_${randomUUID()}`,
        output_index: 0,
        content_index: 0,
      };

      for (let at = 0; at < audio.length; at += 5 * FRAME)
        this.send({
          type: "response.output_audio.delta",
          ...part,
          delta: audio.subarray(at, at + 5 * FRAME).toString("base64"),
        });
      this.send({ type: "response.output_audio.done", ...part });
      return [{ id: part.item_id, type: "message" }];
    });
  }

  receive(event) {
    if (this.closed) return;
    switch (event.type) {
      case "session.update":
        this.send({ type: "session.updated", session: event.session });
        // Only the transcription of an answer switches turn detection off.
        if (event.session.audio?.input?.turn_detection === null)
          this.role = "transcription";
        return;
      case "input_audio_buffer.append":
        this.append(Buffer.from(event.audio, "base64"));
        return;
      case "input_audio_buffer.clear":
        this.dialogue?.forget();
        return;
      case "input_audio_buffer.commit":
        this.transcribe();
        return;
      case "conversation.item.create":
        this.item(event.item);
        return;
      case "response.create":
        this.answer(event.response ?? {});
        return;
    }
  }

  append(bytes) {
    if (this.role === "transcription") return void this.audio.push(bytes);
    this.asDialogue().hear(bytes);
  }

  asDialogue() {
    this.role = "dialogue";
    return (this.dialogue ??= new Dialogue(this));
  }

  transcribe() {
    const item_id = `item_${randomUUID()}`;
    this.send({ type: "input_audio_buffer.committed", item_id });
    const {
      id,
      text = "",
      heard,
    } = this.peer.recognise(Buffer.concat(this.audio));
    this.peer.note("transcribed", this, { clip: id, heard });
    this.send({
      type: "conversation.item.input_audio_transcription.completed",
      item_id,
      content_index: 0,
      transcript: text,
    });
  }

  item(item) {
    if (item.type === "function_call_output")
      return this.asDialogue().result(item.call_id, JSON.parse(item.output));
    const text = item.content?.[0]?.text ?? "";
    const [, kind] = /^\[([A-Z_]+(?::[a-z_]+)?)\]/u.exec(text) ?? [];
    if (kind === "APPLICATION_EVENT:confirmation_readback_request") {
      this.role = "readback";
      return;
    }
    const json = kind?.startsWith("APPLICATION_EVENT:")
      ? JSON.parse(text.slice(text.indexOf("] ") + 2))
      : undefined;
    this.asDialogue().told(kind, json);
  }

  answer({ metadata, input, instructions }) {
    if (this.role === "readback") return this.say("readback");
    if (metadata?.confirmation_request_id) {
      // The answer came on its own. It is no part of what is said next.
      this.dialogue?.forget();
      const { audio } = input[0].content[0];
      const { id, heard } = this.peer.recognise(Buffer.from(audio, "base64"));
      const { proposal_ref } = JSON.parse(instructions.split("\n").at(-1));
      // Only the recognised refusal clip may reject. A missed, noisy or
      // unrelated answer is unclear, never consent or refusal by default.
      const decision =
        id === this.peer.script.consent
          ? "confirm"
          : this.peer.script.reject && id === this.peer.script.reject
            ? "reject"
            : "unclear";
      this.peer.note("judged", this, { clip: id, heard, decision });
      return this.call(
        "respond_to_confirmation",
        { proposal_ref, decision },
        metadata,
      );
    }
    this.asDialogue().next(metadata);
  }
}

/** The booking, one tool call per response, as far as the results allow. */
class Dialogue {
  stops = { pickup: {}, dropoff: {} };
  todo = [];
  queue = Buffer.alloc(0);
  utterance = [];
  speech = 0;
  silence = 0;
  speaking = false;

  constructor(session) {
    this.session = session;
    this.peer = session.peer;
  }

  stop() {
    this.todo = [];
  }

  forget() {
    this.utterance = [];
    this.speaking = false;
    this.speech = 0;
  }

  // A fixed-energy detector in place of the provider's server VAD.
  hear(bytes) {
    this.queue = Buffer.concat([this.queue, bytes]);
    for (
      ;
      this.queue.length >= FRAME;
      this.queue = this.queue.subarray(FRAME)
    ) {
      const frame = Buffer.from(this.queue.subarray(0, FRAME));
      const active = loud(frame);
      this.speech = active ? this.speech + 1 : 0;
      this.silence = active ? 0 : this.silence + 1;
      this.utterance.push(frame);
      if (!this.speaking) this.utterance = this.utterance.slice(-25);
      if (!this.speaking && this.speech === SPEECH_FRAMES) {
        this.speaking = true;
        this.itemId = `item_${randomUUID()}`;
        this.session.send({
          type: "input_audio_buffer.speech_started",
          item_id: this.itemId,
        });
      } else if (this.speaking && this.silence === SILENCE_FRAMES) {
        this.speaking = false;
        const item_id = this.itemId;
        this.session.send({
          type: "input_audio_buffer.speech_stopped",
          item_id,
        });
        const { id, heard } = this.peer.recognise(
          Buffer.concat(this.utterance),
        );
        this.utterance = [];
        this.peer.note("heard", this.session, { clip: id, heard });
        if (id === this.peer.script.request && !this.asked) {
          this.asked = true;
          this.next();
        } else if (id && this.booked) this.session.say("other");
      }
    }
  }

  result(callId, output) {
    const call = this.session.calls.find(({ done }) => done.call_id === callId);
    this.peer.note("result", this.session, { call, output });
    const { outcome, data = {} } = output;
    const { name, args } = call;
    if (name === "resolve_location") {
      const stop = this.stops[args.field];
      const [candidate] = data.candidates ?? [];
      if (data.location_ref) stop.ref = data.location_ref;
      else if (candidate)
        stop.select = {
          mode: "select",
          field: args.field,
          location_task_ref: data.location_task_ref,
          expected_resolution_version: data.resolution_version,
          candidate_ref: candidate.candidate_ref,
        };
    } else if (name === "prepare_booking" && outcome === "ok") {
      this.proposal = data.proposal_ref;
      this.operation = data.operation_ref;
    } else if (name === "respond_to_confirmation") {
      // An answer that the Worker did not take is "ok" too, but books nothing.
      if (outcome !== "ok") this.unknown = true;
      else if (data.booking_ref) this.todo.push("booked");
    } else if (name === "get_operation_status" && outcome === "ok") {
      this.todo.push("booked");
    }
  }

  told(kind, json) {
    this.peer.note("told", this.session, { kind, json });
    // The booking of a call goes on in a new session once the old one is gone.
    if (kind === "APPLICATION_EVENT:dialogue_restored") this.asked = true;
    // The question was just asked. Speaking now would talk over the answer.
    if (kind === "APPLICATION_EVENT:confirmation_readback_completed")
      this.waiting = true;
    if (kind === "CONFIRMATION_ANSWER_DISCARDED") this.todo.push("again");
    if (kind === "CONNECTION_RESTORED") this.todo.push("restored");
    if (kind === "CONFIRMATION_RESULT") this.todo.push("booked");
  }

  next(metadata) {
    const { session } = this;
    if (this.todo.length) {
      const prompt = this.todo.shift();
      if (prompt === "booked") this.booked = true;
      return session.say(prompt, metadata);
    }
    if (this.waiting) {
      this.waiting = false;
      return session.respond(metadata, () => []);
    }
    // No answer is not a refusal. Ask what became of it, never repeat it.
    if (this.unknown) {
      this.unknown = false;
      const args = { operation_ref: this.operation };
      return session.call("get_operation_status", args, metadata);
    }
    if (!this.asked || this.presented) return session.say("other", metadata);
    for (const [field, stop] of Object.entries(this.stops)) {
      if (stop.ref) continue;
      return session.call(
        "resolve_location",
        stop.select ?? {
          mode: "search",
          field,
          description: this.peer.script.stops[field],
        },
        metadata,
      );
    }
    if (!this.proposal)
      return session.call(
        "prepare_booking",
        {
          pickup_location_ref: this.stops.pickup.ref,
          dropoff_location_ref: this.stops.dropoff.ref,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
        metadata,
      );
    this.presented = true;
    session.call(
      "present_confirmation",
      { proposal_ref: this.proposal },
      metadata,
    );
  }
}

/**
 * @param clips `{ id, text, ulaw }` of every clip the caller can play.
 * @param script `request`, `consent` and optional `reject` are registered clip IDs;
 *   `stops` holds the two addresses. Without a registered reject clip, all
 *   non-consent answers remain unclear.
 * @param onNote `(note)` for each step, in memory only: it holds raw IDs.
 */
export async function startProviderPeer({ port, clips, script, now, onNote }) {
  const sessions = [];
  const peer = {
    script,
    said: {},
    recognise: createRecogniser(clips),
    note: (type, session, fields = {}) =>
      onNote({ type, atMs: now(), session, ...fields }),
  };
  const server = createServer((_request, response) => {
    response.statusCode = 404;
    response.end();
  });
  server.on("upgrade", (request, socket, head) => {
    // The Worker always sends its key, here a made-up one.
    if (!/^Bearer \S+$/u.test(request.headers.authorization ?? ""))
      return void socket.destroy();
    socket.setNoDelay(true);
    const connection = upgradeLoopbackWebSocket(request, socket, head);
    if (connection) sessions.push(new Session(connection, peer));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    sessions,
    open: () => sessions.filter(({ closed }) => !closed).length,
    /** Ends the TCP connection without a WebSocket close, as a lost line does. */
    cut: (session) => session.connection.socket.destroy(),
    async close() {
      const closed = once(server, "close");
      server.close();
      for (const { connection } of sessions) connection.socket.destroy();
      await closed;
    },
  };
}
