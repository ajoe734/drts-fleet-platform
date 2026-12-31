import { randomInt } from "node:crypto";
import { encodeRtpPacket } from "../../sip-to-llm-sim/sip-rtp-ua.mjs";

// One caller and one ExternalMedia connection per isolated bridge. Keep the
// shared bridge's ingress, SIP and WS handling. Replace only its synchronous
// return burst with a paced UDP sender, before INVITE can produce any media.
export function paceReturnAudio(bridge, rx, send, now) {
  const { core } = bridge.ariServer;
  bridge.setNoReturnMode(true);
  core.externalPlaybackPacing = true;
  const handle = core.handleWorkerMediaFrame.bind(core);
  const close = core.closeMediaConnection.bind(core);
  const ssrc = randomInt(1, 0xffffffff);
  let sequenceNumber = randomInt(1, 10000);
  let timestamp = randomInt(1000, 100000);
  const queue = [];
  const stats = {
    forwarded: 0,
    drained_messages: 0,
    cancelled_messages: 0,
    markers: 0,
    first_marker_ms: null,
    first_marker_rx: null,
  };
  let connection,
    flight,
    late = null,
    timer,
    stopped = false,
    audibleUntil = 0,
    unreceivedAudible = 0;

  // #4920 keeps an authorized paired-recording leg clocked with continuous
  // 160-byte ulaw silence (0xff) frames between prompts. Treat those frames as
  // idle clock rather than active speech so drained() can still settle.
  const isIdleSilence = (bytes) =>
    bytes.length === 160 && bytes.every((byte) => byte === 0xff);

  // One outstanding packet. Time starts on actual UA receipt, never on
  // send(). A missing packet cannot release this or a subsequent marker.
  function pump() {
    const message = queue[0];
    if (stopped || flight || !message) return;
    const payload = message.bytes.subarray(
      message.offset,
      message.offset + 160,
    );
    message.offset += payload.length;
    flight = {
      message,
      audible: message.audible,
      packet: encodeRtpPacket({ sequenceNumber, timestamp, ssrc, payload }),
    };
    if (message.audible) unreceivedAudible++;
    sequenceNumber = (sequenceNumber + 1) & 0xffff;
    timestamp = (timestamp + payload.length) >>> 0;
    stats.forwarded++;
    send(flight.packet, payload);
  }

  function finishPacket() {
    if (stopped) return;
    if (!rx.drained) {
      timer = setTimeout(finishPacket, Math.ceil(rx.remainingMs));
      return;
    }
    const { message } = flight;
    flight = undefined;
    // FLUSH may have removed this message during UDP delivery or playout.
    // Its last packet cannot acknowledge anything in the replacement queue.
    if (message === queue[0] && message.offset === message.bytes.length) {
      queue.shift();
      if (core.drainExternalPlaybackFrame(connection)) stats.drained_messages++;
    }
    pump();
  }

  function cancel() {
    stats.cancelled_messages += queue.length;
    queue.length = 0;
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    cancel();
    // Already on the wire when the caller hung up: its receipt still counts.
    late = flight?.packet ?? late;
    flight = undefined;
    unreceivedAudible = 0;
    audibleUntil = 0;
  }

  core.on("media_ws_connected", ({ connectionId }) => {
    if (connection !== undefined) stop();
    connection = connectionId;
  });
  core.on("media_buffering_completed", ({ connectionId }) => {
    if (connectionId !== connection || stopped) return;
    stats.markers++;
    stats.first_marker_ms ??= now();
    stats.first_marker_rx ??= rx.count;
  });
  core.closeMediaConnection = (id) => {
    if (id === connection) stop();
    return close(id);
  };
  core.handleWorkerMediaFrame = (id, frame) => {
    if (stopped || id !== connection) return null;
    const reply = handle(id, frame);
    if (typeof frame === "string") {
      if (frame.trim() === "FLUSH_MEDIA") cancel();
    } else {
      const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
      if (!bytes.length) throw Error("empty_media_frame");
      queue.push({ bytes, offset: 0, audible: !isIdleSilence(bytes) });
      pump();
    }
    return reply;
  };
  return {
    stats,
    stop,
    receive(packet) {
      if (late && packet.equals(late)) {
        late = null;
        rx.append(packet);
        return;
      }
      if (!flight?.packet || !packet.equals(flight.packet)) return;
      rx.append(packet);
      if (flight.audible) {
        unreceivedAudible = Math.max(0, unreceivedAudible - 1);
        audibleUntil = performance.now() + rx.remainingMs;
      }
      flight.packet = null;
      timer = setTimeout(finishPacket, Math.ceil(rx.remainingMs));
    },
    get drained() {
      return (
        !flight?.audible &&
        !queue.some((message) => message.audible) &&
        unreceivedAudible === 0 &&
        performance.now() >= audibleUntil
      );
    },
  };
}
