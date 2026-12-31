// Audio-only provider double. The single-call double asks for a human,
// which also requests recording finalization on hangup. This drill makes
// neither a handoff nor a booking. Pace the reply with real incoming PCMU.
import { CALLER_HZ, countTone } from "./capture.mjs";
import { tone } from "./provider-double.mjs";

export function audioProvider(role) {
  const stats = { opened: 0, open: 0, replies: 0, inputFrames: 0, markers: 0 };
  const marker = role === "primary" ? 700 : 800;
  const delta = tone(role === "primary" ? 950 : 1050, 1).toString("base64");

  function transportFactory() {
    const listeners = { open: [], message: [], close: [], error: [] };
    const emit = (type, event) => listeners[type].forEach((fn) => fn(event));
    let sequence = 0;
    const send = (event) =>
      emit("message", {
        data: JSON.stringify({ event_id: `audio_${++sequence}`, ...event }),
      });
    const id = `audio_${++stats.opened}`;
    stats.open++;
    let closed = false;
    let queue = Buffer.alloc(0);
    let initial = 0;
    function hear(bytes) {
      queue = Buffer.concat([queue, bytes]);
      for (; queue.length >= 160; queue = queue.subarray(160)) {
        const packets = [{ payload: queue.subarray(0, 160) }];
        stats.inputFrames++;
        stats.markers += countTone(packets, marker);
        if (initial < 6) {
          initial += countTone(packets, CALLER_HZ);
          if (initial < 6) continue;
          stats.replies++;
          send({
            type: "response.created",
            response: { id, status: "in_progress" },
          });
        }
        send({
          type: "response.output_audio.delta",
          response_id: id,
          item_id: `item_${id}`,
          output_index: 0,
          content_index: 0,
          delta,
        });
      }
    }
    setImmediate(() => {
      emit("open");
      send({ type: "session.created", session: { id, type: "realtime" } });
    });
    return {
      addEventListener: (type, fn) => listeners[type].push(fn),
      send(data) {
        const event = JSON.parse(data);
        setImmediate(() => {
          if (closed) return;
          if (event.type === "session.update")
            send({ type: "session.updated", session: event.session });
          if (event.type === "input_audio_buffer.append")
            hear(Buffer.from(event.audio, "base64"));
        });
      },
      close() {
        if (closed) return;
        closed = true;
        stats.open--;
        queueMicrotask(() => emit("close"));
      },
    };
  }
  return { transportFactory, stats: () => ({ ...stats }) };
}
