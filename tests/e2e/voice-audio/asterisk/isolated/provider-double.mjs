// Deterministic stand-in for the provider's WebSocket, speaking the OpenAI
// Realtime events the formal Worker already parses. Everything from the Worker's
// duplex session inwards is the product's own code. It proves the media and tool
// path of one call. It says nothing about a real provider.

const RATE = 8000;
const FRAME = 160;
const SPEECH_FRAMES = 5;
const SILENCE_FRAMES = 15;
export const REPLY_HZ = 950;
export const REPLY_FRAMES = 100;

const decode = (byte) => {
  const code = byte ^ 0xff;
  const magnitude = (((code & 15) << 3) + 132) << ((code >> 4) & 7);
  return code & 128 ? 132 - magnitude : magnitude - 132;
};
const encode = (sample) => {
  const biased = Math.min(Math.abs(sample), 32635) + 132;
  const exponent = 31 - Math.clz32(biased) - 7;
  const mantissa = (biased >> (exponent + 3)) & 15;
  return ((sample < 0 ? 128 : 0) | (exponent << 4) | mantissa) ^ 0xff;
};
const loud = (frame) =>
  frame.reduce((sum, byte) => sum + decode(byte) ** 2, 0) >
  frame.length * 1000 ** 2;

/** PCMU tone. `hz` must be a multiple of 50 so that every 20 ms frame is whole cycles. */
export function tone(hz, frames) {
  return Buffer.from(
    Array.from({ length: frames * FRAME }, (_, i) =>
      encode(Math.round(10000 * Math.sin((2 * Math.PI * hz * i) / RATE))),
    ),
  );
}

/**
 * `reply: false` is the no-return control: the same turn and tool call, but no
 * audio ever comes back.
 */
export function createProviderDouble({ reply }) {
  const open = new Set();
  const stats = { opened: 0, inputBytes: 0, toolResults: [], replies: 0 };

  function transport() {
    const listeners = { open: [], message: [], close: [], error: [] };
    const self = {};
    let sequence = 0;
    let speech = 0;
    let silence = 0;
    let speaking = false;
    let asked = false;
    let turnItem;
    let queue = Buffer.alloc(0);
    const emit = (type, event = {}) => {
      for (const listener of listeners[type]) listener(event);
    };
    const send = (event) =>
      emit("message", {
        data: JSON.stringify({ event_id: `event_${++sequence}`, ...event }),
      });
    const id = (kind) => `${kind}_${stats.opened}_${++sequence}`;

    function respond(body) {
      const response = { id: id("resp"), status: "in_progress" };
      send({ type: "response.created", response });
      body(response.id);
      send({
        type: "response.done",
        response: { ...response, status: "completed" },
      });
    }

    function askForAgent() {
      respond((response_id) =>
        send({
          type: "response.function_call_arguments.done",
          response_id,
          item_id: id("item"),
          output_index: 0,
          call_id: id("call"),
          name: "request_handoff",
          arguments: JSON.stringify({
            initiated_by: "customer_request",
            reason_summary: "Synthetic isolated call",
            customer_goal: "Synthetic route assistance",
          }),
        }),
      );
    }

    function speak() {
      stats.replies += 1;
      respond((response_id) => {
        if (!reply) return;
        const part = {
          response_id,
          item_id: id("item"),
          output_index: 0,
          content_index: 0,
        };
        const audio = tone(REPLY_HZ, REPLY_FRAMES);
        for (let at = 0; at < audio.length; at += 5 * FRAME) {
          send({
            type: "response.output_audio.delta",
            ...part,
            delta: audio.subarray(at, at + 5 * FRAME).toString("base64"),
          });
        }
        send({ type: "response.output_audio.done", ...part });
      });
    }

    // A fixed-energy detector in place of the provider's server VAD.
    function hear(audio) {
      stats.inputBytes += audio.length;
      queue = Buffer.concat([queue, audio]);
      for (; queue.length >= FRAME; queue = queue.subarray(FRAME)) {
        const active = loud(queue.subarray(0, FRAME));
        speech = active ? speech + 1 : 0;
        silence = active ? 0 : silence + 1;
        if (!speaking && speech === SPEECH_FRAMES) {
          speaking = true;
          turnItem = id("item");
          send({
            type: "input_audio_buffer.speech_started",
            item_id: turnItem,
          });
        } else if (speaking && silence === SILENCE_FRAMES) {
          speaking = false;
          send({
            type: "input_audio_buffer.speech_stopped",
            item_id: turnItem,
          });
          if (!asked) {
            asked = true;
            askForAgent();
          }
        }
      }
    }

    self.addEventListener = (type, listener) => listeners[type].push(listener);
    self.close = () => {
      if (!open.delete(self)) return;
      queueMicrotask(() => emit("close"));
    };
    self.send = (data) => {
      const event = JSON.parse(data);
      // Never answer inside the caller's own send().
      setImmediate(() => {
        if (!open.has(self)) return;
        if (event.type === "session.update") {
          send({ type: "session.updated", session: event.session });
        } else if (event.type === "input_audio_buffer.append") {
          hear(Buffer.from(event.audio, "base64"));
        } else if (event.item?.type === "function_call_output") {
          stats.toolResults.push(JSON.parse(event.item.output).outcome ?? null);
        } else if (event.type === "response.create") {
          speak();
        }
      });
    };
    stats.opened += 1;
    open.add(self);
    setImmediate(() => {
      emit("open");
      send({
        type: "session.created",
        session: { id: id("sess"), type: "realtime" },
      });
    });
    return self;
  }

  return {
    transportFactory: transport,
    stats: () => ({ ...stats, open: open.size }),
  };
}
