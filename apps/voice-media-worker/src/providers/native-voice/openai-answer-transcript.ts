import type { NativeVoiceTransportLike } from "./duplex-transport";
import type {
  OpenAiRealtimeGaClientEvent,
  OpenAiRealtimeGaInputTranscription,
} from "./types";

/** Connecting and transcribing. The decision itself runs meanwhile. */
const TRANSCRIPT_LIMIT_MS = 6_000;
const MAX_TRANSCRIPT_CHARS = 500;

/**
 * What the caller said in exactly this G.711 μ-law audio, from a connection
 * that holds nothing else. Realtime transcribes only a committed input buffer,
 * never the audio given to `response.create`, and the call's own buffer is cut
 * by the provider's VAD, so its items need not match the judged answer.
 * Committing creates no response. Resolves to undefined if anything about the
 * transcript is missing or doubtful. Never log or forward it.
 * https://developers.openai.com/api/docs/guides/realtime-transcription
 */
export function transcribeAnswer(
  open: () => NativeVoiceTransportLike,
  audio: Uint8Array,
  transcription: OpenAiRealtimeGaInputTranscription,
  signal: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let transport: NativeVoiceTransportLike | undefined;
    let itemId: string | undefined;
    let settled = false;
    const finish = (text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      signal.removeEventListener("abort", abandon);
      try {
        transport?.close(1000, "done");
      } catch {
        // Already closing. Nothing else uses this connection.
      }
      resolve(text);
    };
    const abandon = () => finish();
    const limit = setTimeout(abandon, TRANSCRIPT_LIMIT_MS);
    if (signal.aborted) return finish();
    signal.addEventListener("abort", abandon, { once: true });

    const receive = (data: unknown) => {
      if (typeof data !== "string") return;
      const event = JSON.parse(data) as Record<string, unknown>;
      switch (event.type) {
        case "input_audio_buffer.committed":
          // One commit makes one item. Never guess between two.
          if (itemId !== undefined || typeof event.item_id !== "string")
            return finish();
          itemId = event.item_id;
          return;
        case "conversation.item.input_audio_transcription.completed": {
          const text = event.transcript;
          return finish(
            itemId !== undefined &&
              event.item_id === itemId &&
              typeof text === "string" &&
              text.trim() &&
              text.length <= MAX_TRANSCRIPT_CHARS
              ? text
              : undefined,
          );
        }
        case "conversation.item.input_audio_transcription.failed":
        case "error":
          return finish();
      }
    };
    try {
      const socket = (transport = open());
      const send = (event: OpenAiRealtimeGaClientEvent) =>
        socket.send(JSON.stringify(event));
      socket.addEventListener("open", () => {
        if (settled) return;
        try {
          send({
            type: "session.update",
            session: {
              type: "realtime",
              audio: {
                input: {
                  format: { type: "audio/pcmu" },
                  turn_detection: null,
                  transcription,
                },
              },
            },
          });
          send({
            type: "input_audio_buffer.append",
            audio: Buffer.from(audio).toString("base64"),
          });
          send({ type: "input_audio_buffer.commit" });
        } catch {
          finish();
        }
      });
      socket.addEventListener("message", ({ data }) => {
        if (settled) return;
        try {
          receive(data);
        } catch {
          finish();
        }
      });
      socket.addEventListener("error", abandon);
      socket.addEventListener("close", abandon);
    } catch {
      finish();
    }
  });
}
