/** The part of a socket double that a transcription needs. */
export interface TranscriptionWire {
  open(): void;
  message(event: object): void;
}

/** What the Realtime API sends on a connection whose committed input buffer is
 * transcribed. Event names and fields follow the published reference.
 * https://developers.openai.com/api/docs/guides/realtime-transcription */
export function answerTranscription(
  wire: TranscriptionWire,
  transcript: string,
  item_id = "answer-audio",
) {
  wire.open();
  wire.message({ type: "session.created", session: { id: "transcription" } });
  wire.message({ type: "input_audio_buffer.committed", item_id });
  wire.message({
    type: "conversation.item.input_audio_transcription.completed",
    item_id,
    content_index: 0,
    transcript,
  });
}
