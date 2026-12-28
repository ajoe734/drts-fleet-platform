/**
 * Types and wire event contracts for the native voice candidate adapter (SD §14).
 * 
 * Formal references:
 * - OpenAI Realtime API: https://developers.openai.com/api/docs/guides/realtime
 * - Realtime SIP Telephony: https://developers.openai.com/api/docs/guides/realtime-sip
 * - Realtime Costs & Usage: https://developers.openai.com/api/docs/guides/realtime-costs
 */

export const OPENAI_REALTIME_DOCS_REF = "https://developers.openai.com/api/docs/guides/realtime" as const;
export const OPENAI_REALTIME_SIP_REF = "https://developers.openai.com/api/docs/guides/realtime-sip" as const;
export const OPENAI_REALTIME_COSTS_REF = "https://developers.openai.com/api/docs/guides/realtime-costs" as const;
export const OPENAI_REALTIME_REFERENCE_REF = "https://developers.openai.com/api/reference/resources/realtime" as const;
export const OPENAI_REALTIME_DEPRECATIONS_REF = "https://developers.openai.com/api/docs/deprecations" as const;

/** Retired beta identifiers (model shutdown 2026-05-07, `OpenAI-Beta: realtime=v1`
 * header shutdown 2026-05-12 per `OPENAI_REALTIME_DEPRECATIONS_REF`). Kept only
 * for `native-voice-adapter.ts`'s historical UV-EXEC-026 fixture trace, which
 * this task's review (review-ccca10ed/review.md, R1, 2026-11-30) deliberately
 * keeps isolated rather than migrated in place -- see
 * `OPENAI_REALTIME_GA_MODEL_ID` below for the current (GA) identifier the new
 * `openai-realtime-duplex-session.ts` session actually speaks on the wire. */
export const OPENAI_REALTIME_MODEL_ID = "gpt-4o-realtime-preview-2024-12-17" as const;
export const OPENAI_REALTIME_PROTOCOL_VERSION = "v1" as const;

/** Current (GA) Realtime model id; no `OpenAI-Beta` header is sent for it --
 * that interface was retired (see `OPENAI_REALTIME_MODEL_ID` doc comment). */
export const OPENAI_REALTIME_GA_MODEL_ID = "gpt-realtime" as const;

/** Replacement GA Realtime model id per `OPENAI_REALTIME_DEPRECATIONS_REF`
 * (`gpt-realtime` scheduled deprecation 2027-01-20). */
export const OPENAI_REALTIME_2_1_MODEL_ID = "gpt-realtime-2.1" as const;

export const SUPPORTED_OPENAI_REALTIME_GA_MODEL_IDS = [
  OPENAI_REALTIME_GA_MODEL_ID,
  OPENAI_REALTIME_2_1_MODEL_ID,
] as const;

export type OpenAiRealtimeGaModelId =
  (typeof SUPPORTED_OPENAI_REALTIME_GA_MODEL_IDS)[number];

export function isSupportedOpenAiRealtimeGaModelId(
  value: string,
): value is OpenAiRealtimeGaModelId {
  return (SUPPORTED_OPENAI_REALTIME_GA_MODEL_IDS as readonly string[]).includes(
    value,
  );
}

export type NativeVoiceCandidateId = "openai_realtime" | "gemini_live";
export type NativeVoiceAudioFormat = "g711_ulaw" | "g711_alaw" | "pcm16";

export interface NativeVoiceTurnDetection {
  type: "server_vad";
  threshold: number;
  prefix_padding_ms?: number;
  silence_duration_ms: number;
  create_response?: boolean;
}

export interface NativeVoiceProfile {
  candidateId: "openai_realtime";
  provider: "openai";
  modelId: typeof OPENAI_REALTIME_MODEL_ID | OpenAiRealtimeGaModelId;
  /** `"ga"` marks the current protocol (`openai-realtime-duplex-session.ts`);
   * the retired `"v1"` beta value is kept only for the UV-EXEC-026 fixture
   * adapter's profile. Neither value is sent as a header for GA sessions. */
  protocolVersion: typeof OPENAI_REALTIME_PROTOCOL_VERSION | "ga";
  inputAudioFormat: NativeVoiceAudioFormat;
  outputAudioFormat: NativeVoiceAudioFormat;
  /** GA Realtime `audio/pcm` is wire-fixed at 24000 Hz and the G.711 formats
   * (`g711_ulaw`/`g711_alaw`) are wire-fixed at 8000 Hz (fixed-rate, carry no
   * `rate` field at all) -- `16000` is kept in this field's declared type for
   * other candidates/profiles, but `OpenAiRealtimeDuplexSession.assertCanConnect()`
   * rejects it, and any format/rate combination that does not match its
   * format's single wire-fixed rate, for `openai_realtime` (review-270f948b
   * R7, review-db1a34fc R8). */
  sampleRateHz: 8000 | 16000 | 24000;
  voice: "shimmer" | "alloy" | "echo" | "ash" | "coral" | "fable" | "onyx" | "nova" | "sage" | "verse";
  turnDetection: NativeVoiceTurnDetection;
  /** Account/billing capability is strictly gated at UV-EXEC-027/028. */
  accountCapabilityVerified: boolean;
  supportedLanguages: readonly string[];
  unverifiedLanguages: readonly string[];
}

// ---------------------------------------------------------------------------
// Client wire events (Media Worker -> Provider)
// ---------------------------------------------------------------------------

export interface RealtimeToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface RealtimeSessionConfig {
  modalities?: ("text" | "audio")[];
  instructions?: string;
  voice?: string;
  input_audio_format?: NativeVoiceAudioFormat;
  output_audio_format?: NativeVoiceAudioFormat;
  input_audio_transcription?: {
    model: string;
  } | null;
  turn_detection?: NativeVoiceTurnDetection | null;
  tools?: RealtimeToolDefinition[];
  tool_choice?: "auto" | "none" | "required" | { type: "function"; name: string };
  temperature?: number;
  max_response_output_tokens?: number | "inf";
}

export interface RealtimeSessionUpdateEvent {
  event_id?: string;
  type: "session.update";
  session: RealtimeSessionConfig;
}

export interface RealtimeInputAudioBufferAppendEvent {
  event_id?: string;
  type: "input_audio_buffer.append";
  audio: string; // base64-encoded audio chunk
}

export interface RealtimeInputAudioBufferCommitEvent {
  event_id?: string;
  type: "input_audio_buffer.commit";
}

export interface RealtimeInputAudioBufferClearEvent {
  event_id?: string;
  type: "input_audio_buffer.clear";
}

export interface RealtimeConversationItemCreateEvent {
  event_id?: string;
  type: "conversation.item.create";
  previous_item_id?: string | null;
  item: {
    id?: string;
    type: "message" | "function_call" | "function_call_output";
    role?: "user" | "assistant" | "system";
    content?: Array<{
      type: "input_text" | "input_audio" | "text" | "audio";
      text?: string;
      audio?: string; // base64
    }>;
    call_id?: string;
    output?: string;
  };
}

export interface RealtimeConversationItemTruncateEvent {
  event_id?: string;
  type: "conversation.item.truncate";
  item_id: string;
  content_index: number;
  audio_end_ms: number;
}

export interface RealtimeResponseCreateEvent {
  event_id?: string;
  type: "response.create";
  response?: {
    modalities?: ("text" | "audio")[];
    instructions?: string;
    voice?: string;
    output_audio_format?: NativeVoiceAudioFormat;
    tools?: RealtimeToolDefinition[];
    tool_choice?: string;
    temperature?: number;
    max_output_tokens?: number | "inf";
  };
}

export interface RealtimeResponseCancelEvent {
  event_id?: string;
  type: "response.cancel";
  response_id?: string;
}

export type RealtimeClientEvent =
  | RealtimeSessionUpdateEvent
  | RealtimeInputAudioBufferAppendEvent
  | RealtimeInputAudioBufferCommitEvent
  | RealtimeInputAudioBufferClearEvent
  | RealtimeConversationItemCreateEvent
  | RealtimeConversationItemTruncateEvent
  | RealtimeResponseCreateEvent
  | RealtimeResponseCancelEvent;

// ---------------------------------------------------------------------------
// Server wire events (Provider -> Media Worker)
// ---------------------------------------------------------------------------

export interface RealtimeSessionCreatedEvent {
  event_id: string;
  type: "session.created";
  session: RealtimeSessionConfig & { id: string };
}

export interface RealtimeSessionUpdatedEvent {
  event_id: string;
  type: "session.updated";
  session: RealtimeSessionConfig;
}

/**
 * UV-NATIVE-001: server ack of `response.create`, carried before any
 * `response.audio.delta`/`response.function_call_arguments.done`/
 * `response.done` for that response. The duplex session contract
 * (`../duplex-transport.ts`) uses this as the single authoritative point
 * where a response id becomes "active" -- every later response-scoped event
 * is checked against it so a stale or superseded response id is never
 * mistaken for the live turn.
 */
export interface RealtimeResponseCreatedEvent {
  event_id: string;
  type: "response.created";
  response: {
    id: string;
    status: "in_progress";
    metadata?: Record<string, string> | null;
  };
}

/** UV-NATIVE-001: optional input transcription (`session.input_audio_transcription`).
 * Only sent when that session field is configured; the duplex session only
 * surfaces this to callers when `supportsInputTranscript` is true. */
export interface RealtimeInputAudioTranscriptionCompletedEvent {
  event_id: string;
  type: "conversation.item.input_audio_transcription.completed";
  item_id: string;
  content_index: number;
  transcript: string;
}

export interface RealtimeInputAudioTranscriptionFailedEvent {
  event_id: string;
  type: "conversation.item.input_audio_transcription.failed";
  item_id: string;
  content_index: number;
  error: {
    type: string;
    code?: string;
    message: string;
  };
}

export interface RealtimeSpeechStartedEvent {
  event_id: string;
  type: "input_audio_buffer.speech_started";
  audio_start_ms: number;
  item_id: string;
}

export interface RealtimeSpeechStoppedEvent {
  event_id: string;
  type: "input_audio_buffer.speech_stopped";
  audio_end_ms: number;
  item_id: string;
}

export interface RealtimeAudioDeltaEvent {
  event_id: string;
  type: "response.audio.delta";
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string; // base64 chunk
}

export interface RealtimeAudioDoneEvent {
  event_id: string;
  type: "response.audio.done";
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
}

export interface RealtimeFunctionCallArgumentsDoneEvent {
  event_id: string;
  type: "response.function_call_arguments.done";
  response_id: string;
  item_id: string;
  output_index: number;
  call_id: string;
  name: string;
  arguments: string; // JSON serialized string
}

export interface RealtimeResponseDoneEvent {
  event_id: string;
  type: "response.done";
  response: {
    id: string;
    status: "completed" | "cancelled" | "failed" | "incomplete";
    metadata?: Record<string, string> | null;
    status_details?: Record<string, unknown>;
    output: Array<{
      id: string;
      type: "message" | "function_call" | "reasoning";
      role?: "assistant";
      name?: string;
      call_id?: string;
      arguments?: string;
    }>;
    usage?: {
      total_tokens: number;
      input_tokens: number;
      output_tokens: number;
      input_token_details?: {
        cached_tokens: number;
        text_tokens: number;
        audio_tokens: number;
        cached_tokens_details?: {
          text_tokens?: number;
          audio_tokens?: number;
          image_tokens?: number;
        };
        image_tokens?: number;
      };
      output_token_details?: {
        text_tokens: number;
        audio_tokens: number;
      };
    };
  };
}

export interface RealtimeErrorEvent {
  event_id: string;
  type: "error";
  error: {
    type: string;
    code?: string;
    message: string;
    param?: string | null;
    /** The client event that caused the error, if any. */
    event_id?: string | null;
  };
}

export type RealtimeServerEvent =
  | RealtimeSessionCreatedEvent
  | RealtimeSessionUpdatedEvent
  | RealtimeResponseCreatedEvent
  | RealtimeSpeechStartedEvent
  | RealtimeSpeechStoppedEvent
  | RealtimeAudioDeltaEvent
  | RealtimeAudioDoneEvent
  | RealtimeFunctionCallArgumentsDoneEvent
  | RealtimeInputAudioTranscriptionCompletedEvent
  | RealtimeInputAudioTranscriptionFailedEvent
  | RealtimeResponseDoneEvent
  | RealtimeErrorEvent;

// ---------------------------------------------------------------------------
// GA (current) protocol -- `openai-realtime-duplex-session.ts` only
// (UV-NATIVE-001, review-ccca10ed/review.md R1, 2026-11-30). Session/response
// configuration moved from flat `modalities`/`input_audio_format`/
// `output_audio_format` fields to `output_modalities` plus a structured
// `audio.input`/`audio.output` object per `OPENAI_REALTIME_REFERENCE_REF`;
// server audio deltas moved from `response.audio.*` to
// `response.output_audio.*`. Every other event name/shape above
// (function call, response.done, error, transcription, speech, cancel,
// truncate, input-audio-buffer) is unchanged and reused as-is by the GA
// client/server unions below -- the review did not find those renamed.
// ---------------------------------------------------------------------------

export type OpenAiRealtimeGaAudioFormatType = "audio/pcmu" | "audio/pcma" | "audio/pcm";

/** GA `session.update`/`response.create` accept exactly one output modality
 * (never both `text` and `audio` together) per the official reference
 * (`OPENAI_REALTIME_REFERENCE_REF`, confirmed in review-270f948b R1a-c,
 * 2026-11-30); audio responses already carry an output transcript, so audio
 * alone covers this session's needs. */
export type OpenAiRealtimeGaOutputModalities = ["text"] | ["audio"];

export interface OpenAiRealtimeGaAudioFormat {
  type: OpenAiRealtimeGaAudioFormatType;
  /** Only present for `audio/pcm`; `audio/pcmu`/`audio/pcma` are fixed-rate
   * 8 kHz G.711 companding and carry no `rate`. */
  rate?: 24000;
}

/** Maps this profile's provider-neutral `NativeVoiceAudioFormat` to the
 * current GA wire format object. */
export function toOpenAiRealtimeGaAudioFormat(
  format: NativeVoiceAudioFormat,
): OpenAiRealtimeGaAudioFormat {
  switch (format) {
    case "g711_ulaw":
      return { type: "audio/pcmu" };
    case "g711_alaw":
      return { type: "audio/pcma" };
    case "pcm16":
      return { type: "audio/pcm", rate: 24000 };
  }
}

export interface OpenAiRealtimeGaInputTranscription {
  model: string;
  /** Hints for `gpt-transcribe`. Older models only accept `language`. */
  languages?: string[];
}

export interface OpenAiRealtimeGaSessionAudioInput {
  format: OpenAiRealtimeGaAudioFormat;
  turn_detection?: NativeVoiceTurnDetection | null;
  transcription?: OpenAiRealtimeGaInputTranscription | null;
}

export interface OpenAiRealtimeGaSessionAudioOutput {
  format: OpenAiRealtimeGaAudioFormat;
  voice?: string;
}

export interface OpenAiRealtimeGaSessionConfig {
  /** Required realtime-session discriminator (review-270f948b R1a); the
   * retired beta protocol's `session.update` carried no such field. */
  type: "realtime";
  output_modalities?: OpenAiRealtimeGaOutputModalities;
  instructions?: string;
  tools?: RealtimeToolDefinition[];
  tool_choice?: "auto" | "none" | "required" | { type: "function"; name: string };
  temperature?: number;
  max_output_tokens?: number | "inf";
  reasoning?: {
    effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  };
  audio?: {
    input?: OpenAiRealtimeGaSessionAudioInput;
    output?: OpenAiRealtimeGaSessionAudioOutput;
  };
}

export interface OpenAiRealtimeGaSessionUpdateEvent {
  event_id?: string;
  type: "session.update";
  session: OpenAiRealtimeGaSessionConfig;
}

export interface OpenAiRealtimeGaResponseCreateEvent {
  event_id?: string;
  type: "response.create";
  response?: {
    /** Explicit input replaces conversation history for just this response. */
    input?: Array<{
      type: "message";
      role: "user";
      content: Array<{ type: "input_audio"; audio: string }>;
    }>;
    conversation?: "auto" | "none";
    metadata?: Record<string, string>;
    output_modalities?: OpenAiRealtimeGaOutputModalities;
    instructions?: string;
    tools?: RealtimeToolDefinition[];
    tool_choice?: string;
    temperature?: number;
    max_output_tokens?: number | "inf";
  };
}

export type OpenAiRealtimeGaClientEvent =
  | OpenAiRealtimeGaSessionUpdateEvent
  | RealtimeInputAudioBufferAppendEvent
  | RealtimeInputAudioBufferCommitEvent
  | RealtimeInputAudioBufferClearEvent
  | RealtimeConversationItemCreateEvent
  | RealtimeConversationItemTruncateEvent
  | OpenAiRealtimeGaResponseCreateEvent
  | RealtimeResponseCancelEvent;

/** The GA Realtime API always returns these on a session resource
 * (`session.created`/`session.updated`); they describe the existing
 * server-side session, never a valid field of an outgoing `session.update`
 * request (R9, review-41dc21c0/review.md). Optional here only because this
 * task's synthetic fixtures may omit them -- a real server response always
 * includes all three. */
export interface OpenAiRealtimeGaSessionResponseMetadata {
  id?: string;
  object?: "realtime.session";
  expires_at?: number;
  model?: string;
}

export interface OpenAiRealtimeGaSessionCreatedEvent {
  event_id: string;
  type: "session.created";
  session: OpenAiRealtimeGaSessionConfig & OpenAiRealtimeGaSessionResponseMetadata & { id: string };
}

export interface OpenAiRealtimeGaSessionUpdatedEvent {
  event_id: string;
  type: "session.updated";
  session: OpenAiRealtimeGaSessionConfig & OpenAiRealtimeGaSessionResponseMetadata;
}

export interface OpenAiRealtimeGaAudioOutputDeltaEvent {
  event_id: string;
  type: "response.output_audio.delta";
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string; // base64 chunk
}

export interface OpenAiRealtimeGaAudioOutputDoneEvent {
  event_id: string;
  type: "response.output_audio.done";
  response_id: string;
  item_id: string;
  output_index: number;
  content_index: number;
}

export type OpenAiRealtimeGaServerEvent =
  | OpenAiRealtimeGaSessionCreatedEvent
  | OpenAiRealtimeGaSessionUpdatedEvent
  | RealtimeResponseCreatedEvent
  | RealtimeSpeechStartedEvent
  | RealtimeSpeechStoppedEvent
  | OpenAiRealtimeGaAudioOutputDeltaEvent
  | OpenAiRealtimeGaAudioOutputDoneEvent
  | RealtimeFunctionCallArgumentsDoneEvent
  | RealtimeInputAudioTranscriptionCompletedEvent
  | RealtimeInputAudioTranscriptionFailedEvent
  | RealtimeResponseDoneEvent
  | RealtimeErrorEvent;

// ---------------------------------------------------------------------------
// Truncation, Fencing & Unknowns Tracking Records
// ---------------------------------------------------------------------------

export interface NativeVoiceTruncationRecord {
  itemId: string;
  audioEndMs: number;
  truncatedAt: string;
  reason: "caller_barge_in" | "turn_cancelled" | "epoch_fenced";
}

export interface NativeVoiceUnknownsRecord {
  nanTwSupport: "unknown_pending_live";
  hakTwSupport: "unknown_pending_live";
  carrierPstnPacketLoss: "unknown_pending_live";
  exactLiveCostTwd: "unknown_pending_live";
  rationale: string;
}

/**
 * VCS-CONTRACT-001: Frozen provider capability, wire tool-result submission,
 * and scheduler policy contracts shared across native adapters.
 */
export interface NativeVoiceProviderCapabilities {
  readonly candidateId: NativeVoiceCandidateId;
  readonly supportsInputTranscript: boolean;
  readonly supportsAudioMsTruncate: boolean;
  readonly supportsParallelToolCalls: boolean;
  readonly taiwaneseUnderstandingVerified: boolean;
  readonly mixedLanguageUnderstandingVerified: boolean;
  readonly taiwaneseSpeechOutputVerified: boolean;
}

export interface NativeVoiceToolResultWireSubmission {
  readonly callId: string;
  readonly connectionGeneration: number;
  readonly serializedOutput: string;
  readonly triggerResponseAfterSubmit: boolean;
}

export interface NativeVoiceSchedulerPolicy {
  readonly maxConcurrentReadTools: number;
  readonly coalesceBatchToolResultsBeforeResponse: boolean;
  readonly fenceStaleConnectionGenerations: boolean;
}
