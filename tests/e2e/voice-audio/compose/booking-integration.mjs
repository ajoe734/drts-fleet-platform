// Local COMPOSE only. Observe the isolated socket without changing either
// direction. The peer represents speech with markers, so even a byte-exact
// match is transport evidence only. No transcript or live credit is inferred.
import { readFileSync } from "node:fs";
import { digestBytes } from "../evidence/format.mjs";
import { canonical } from "../faults/isolated/provider-peer.mjs";
import { wholeRecords } from "../faults/isolated/media.mjs";
import { readUdpDatagrams } from "../rtp/pbx-capture.mjs";
import { decodeRtpPacket } from "../sip-to-llm-sim/sip-rtp-ua.mjs";

function need(value, code) {
  if (!value) throw Object.assign(new Error(code), { code });
}

// UA CLOCK_MONOTONIC and process.hrtime use the same kernel clock on this VM.
// performance.now() (used by the API execution observer) has a different origin.
export const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);

const prefix = "[APPLICATION_EVENT:confirmation_readback_request] ";
export function observeDuplexReadback() {
  let request;
  return {
    attach(collector) {
      let own = false;
      return {
        ...collector,
        hook(direction, data) {
          collector.hook(direction, data);
          if (direction !== "sent" && direction !== "message") return;
          const frame = JSON.parse(data);
          const text = frame.item?.content?.[0]?.text;
          if (
            direction === "sent" &&
            frame.type === "conversation.item.create" &&
            text?.startsWith(prefix)
          ) {
            const body = JSON.parse(text.slice(prefix.length));
            need(
              !request &&
                body.confirmation_id &&
                body.verbatim_only === true &&
                typeof body.authoritative_readback === "string" &&
                body.authoritative_readback,
              "ambiguous_readback",
            );
            own = true;
            request = {
              confirmation: body.confirmation_id,
              scriptSha256: digestBytes(body.authoritative_readback),
              chunks: [],
            };
          }
          if (!own || direction !== "message") return;
          if (frame.type === "response.created") {
            need(!request.id && frame.response.id, "ambiguous_readback");
            request.id = frame.response.id;
          } else if (frame.type === "response.output_audio.delta") {
            need(
              request.id && request.id === frame.response_id && !request.done,
              "readback_audio",
            );
            request.chunks.push(Buffer.from(frame.delta, "base64"));
          } else if (frame.type === "response.output_audio.done") {
            need(
              request.id && request.id === frame.response_id && !request.done,
              "readback_audio",
            );
            request.done = true;
          } else if (frame.type === "response.done") {
            need(
              request.done &&
                !request.completed &&
                frame.response.id === request.id &&
                frame.response.status === "completed",
              "readback_terminal",
            );
            request.completed = true;
          }
        },
      };
    },
    rendered(confirmation, notes) {
      const spoken = notes.filter((n) => n.type === "spoke");
      need(
        request?.completed &&
          request.confirmation === confirmation &&
          spoken.length === 1 &&
          spoken[0].prompt === "readback" &&
          spoken[0].responseId === request.id,
        "unbound_readback_audio",
      );
      const renderedPcmu = Buffer.concat(request.chunks);
      need(
        renderedPcmu.length && renderedPcmu.equals(spoken[0].audio),
        "readback_audio",
      );
      return { scriptSha256: request.scriptSha256, renderedPcmu };
    },
  };
}

// Take one continuous range on the negotiated PBX leg. Selecting only
// individually matching packets could hide an insertion, replay or gap.
export function contiguousPlayback(packets, audio) {
  const expected = canonical(audio);
  need(expected.length && expected.length % 160 === 0, "readback_audio");
  const bytes = canonical(Buffer.concat(packets.map((p) => p.payload)));
  const start = bytes.indexOf(expected);
  need(
    start >= 0 && start % 160 === 0 && bytes.lastIndexOf(expected) === start,
    "unheard_readback",
  );
  const received = packets.slice(start / 160, (start + expected.length) / 160);
  need(
    received.every(
      (p, i) =>
        p.payloadType === 0 &&
        p.payload.length === 160 &&
        p.ssrc === received[0].ssrc &&
        ((p.sequenceNumber - received[0].sequenceNumber) & 65535) === i &&
        (p.timestamp - received[0].timestamp) >>> 0 === 160 * i,
    ),
    "readback_sequence",
  );
  return received;
}

export function completedPlayback({
  pcap,
  wire,
  notes,
  frames,
  slot,
  exchanges,
}) {
  const [present, ack, extra] = exchanges.filter(
    (e) =>
      e.session_id === slot.voice_session_id &&
      (e.name === "present_confirmation" || e.kind === "confirmation_readback"),
  );
  const [played, start, end] = frames
    .filter((f) =>
      ["played", "speech_started", "speech_ended"].includes(f.type),
    )
    .slice(-3);
  need(
    !extra &&
      played?.type === "played" &&
      start?.type === "speech_started" &&
      end?.type === "speech_ended" &&
      end.id === start.id &&
      present?.data?.data?.confirmation_id === slot.confirmation_id &&
      ack?.confirmation_id === slot.confirmation_id &&
      ack.data.armed === true,
    "unbound_readback",
  );
  const render = wire.rendered(slot.confirmation_id, notes);
  const datagrams = readUdpDatagrams(wholeRecords(readFileSync(pcap)));
  const port = datagrams.find((d) => d.from === 16000)?.to;
  const incoming = datagrams
    .filter((d) => d.to === 16000 && d.from === port)
    .map((d) => decodeRtpPacket(d.payload));
  const received = contiguousPlayback(incoming, render.renderedPcmu);
  return {
    received,
    observation: {
      phase: "completed",
      speechId: end.id,
      startedAtMs: start.atMs,
      audioSha256: end.audio.sha256,
      presentedAtMs: present.completedMs,
      // Only after playout does the Worker issue readback-completed.
      atMs: ack.requestedMs,
      armedAtMs: ack.completedMs,
      playbackGeneration:
        ack.data.playback_generation ?? ack.data.playbackGeneration,
      readback: {
        ...render,
        playbackId: present.data.data.readback_playback_id,
        receivedPcmu: Buffer.concat(received.map((p) => p.payload)),
      },
    },
  };
}

export function replyComplete(frames, notes, offset, sha256) {
  const played = frames.filter(
    (f) => f.type === "played" && f.sha256 === sha256,
  );
  if (!played.length) return false;
  const speech = frames
    .slice(frames.indexOf(played[0]) + 1)
    .filter((f) =>
      ["played", "speech_started", "speech_ended"].includes(f.type),
    );
  const turn = notes.slice(offset);
  const result = turn.findIndex(
    (n) => n.type === "result" && n.call?.name === "respond_to_confirmation",
  );
  const spoken = turn.filter((n) => n.type === "spoke");
  need(
    played.length === 1 &&
      speech.length <= 2 &&
      spoken.length <= 1 &&
      (!spoken.length ||
        (result >= 0 &&
          turn.indexOf(spoken[0]) > result &&
          spoken[0].prompt === "booked")),
    "unexpected_booking_response",
  );
  if (speech.length < 2 || !spoken.length) return false;
  need(
    speech[0].type === "speech_started" &&
      speech[1].type === "speech_ended" &&
      speech[0].id === speech[1].id &&
      speech[0].atMs >= played[0].atMs &&
      speech[1].atMs > speech[0].atMs,
    "unexpected_booking_response",
  );
  return speech[1];
}
