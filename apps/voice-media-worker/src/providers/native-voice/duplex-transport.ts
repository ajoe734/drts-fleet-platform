/**
 * Provider-neutral native (speech-to-speech) duplex session contract
 * (SD §14, UV-NATIVE-001).
 *
 * Deliberately separate from `VoiceDialogueProvider.propose()`
 * (../../dialogue/voice-dialogue-provider.ts): that contract is
 * transcript-in / text-and-tools-out and assumes a synchronous one-shot
 * turn -- exactly the shape `OpenAiRealtimeFixtureAdapter`
 * (./native-voice-adapter.ts, UV-EXEC-026) already has to force itself into
 * so it can stand in for a text dialogue provider in the comparison
 * harness. A real native speech-to-speech candidate is a long-lived
 * bidirectional audio/event stream: duplex audio frames, optional input
 * transcription, tool proposals, usage, ordering, cancel/truncate,
 * reconnect and termination all happen independently of any single "turn",
 * and none of that fits a request/response `propose()` call. This module
 * defines that session shape without assuming any one vendor's wire
 * protocol; `./openai-realtime-duplex-session.ts` is the first (and
 * currently only) concrete implementation, over the OpenAI Realtime
 * protocol documented at `OPENAI_REALTIME_DOCS_REF` (./types.ts).
 *
 * `OpenAiRealtimeFixtureAdapter` and `RealtimeSharedGateBridge`
 * (./native-voice-adapter.ts, ./shared-gate-bridge.ts) are untouched by
 * this module and keep serving UV-EXEC-026's text-dialogue comparison
 * role; `OpenAiRealtimeDuplexSession` reuses their tool-catalog mapping and
 * barge-in fencing instead of duplicating it.
 */

import type { NativeVoiceTruncationRecord } from "./types";
import type {
  DurableApplicationEvent,
  VoiceAgentToolCall,
  VoiceToolExecutionResult,
} from "@drts/contracts";

// ---------------------------------------------------------------------------
// Transport seam -- same shape as `TwmWebSocketLike`/`TwmWebSocketFactory`
// (../twm/twm-network-client.ts), kept as an independent type (not shared
// code) because native-voice and TWM are peer provider integrations with
// separate ownership and lifecycles (see that module's own doc comment for
// why TWM itself does this). Satisfied by an in-memory test double in every
// test in this wave; a real network implementation (which would need a
// WebSocket client capable of an `Authorization` header -- the platform
// `WebSocket` global cannot set one) is deferred to the task that wires a
// verified OpenAI account (UV-EXEC-027/028 gate `accountCapabilityVerified`
// to `false` until then) -- see ./openai-realtime-duplex-session.ts module
// doc for why that is not fabricated here.
// ---------------------------------------------------------------------------

export interface NativeVoiceTransportEvent {
  readonly data?: unknown;
}

/** Minimal surface a duplex session needs from a transport -- satisfied by
 * a real WebSocket client or a test double, never constructed here. */
export interface NativeVoiceTransportLike {
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: NativeVoiceTransportEvent) => void,
  ): void;
}

export type NativeVoiceTransportFactory = (
  url: string,
  headers: Readonly<Record<string, string>>,
) => NativeVoiceTransportLike;

// ---------------------------------------------------------------------------
// Duplex session events (provider -> session consumer). Each variant is
// provider-neutral: a future second candidate adapter emits the same event
// shapes from its own wire protocol instead of this module depending on any
// one vendor's event names.
// ---------------------------------------------------------------------------

export interface NativeVoiceSessionReadyEvent {
  kind: "session_ready";
  sessionId: string;
}

export interface NativeVoiceResponseStartedEvent {
  kind: "response_started";
  responseId: string;
  /** The `requestResponse` reference which this response answers. */
  promptRef?: string;
}

export interface NativeVoiceAudioOutputEvent {
  kind: "audio_output";
  responseId: string;
  itemId: string;
  outputIndex: number;
  contentIndex: number;
  /** Monotonically increasing per session in the order this session
   * actually processed the chunk. The wire protocol carries no sequence
   * number of its own; this lets a caller/test assert ordering was
   * preserved end to end. */
  sequence: number;
  audio: Uint8Array;
}

export interface NativeVoiceAudioOutputDoneEvent {
  kind: "audio_output_done";
  responseId: string;
  itemId: string;
  outputIndex: number;
  contentIndex: number;
}

export interface NativeVoiceInputSpeechEvent {
  kind: "input_speech_started" | "input_speech_stopped";
  itemId: string;
}

/** Emitted only when `NativeAudioDuplexSession.supportsInputTranscript` is
 * `true` for this session's configuration. */
export interface NativeVoiceInputTranscriptEvent {
  kind: "input_transcript";
  itemId: string;
  transcript: string;
}

/** Exactly one locally screened, completed G.711 caller segment. The worker
 * owns the identifier. Never accept it from model-generated tool arguments. */
export interface NativeConfirmationInput {
  readonly requestId: string;
  readonly audio: Uint8Array;
  readonly instructions: string;
}

export interface NativeVoiceToolProposalEvent {
  readonly confirmationRequestId?: string;
  /** Provider cancellation can race the serialized mutation queue. */
  readonly isConfirmationCurrent?: () => boolean;
  /** Aborts when this confirmation proposal is revoked before completion. */
  readonly confirmationSignal?: AbortSignal;
  kind: "tool_proposal";
  responseId: string;
  itemId: string;
  callId: string;
  proposal: VoiceAgentToolCall;
}

export interface NativeVoiceUsageEvent {
  kind: "usage";
  responseId: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
}

export type NativeVoiceTruncatedEvent = NativeVoiceTruncationRecord & {
  kind: "truncated";
};

export interface NativeVoiceCancelledEvent {
  kind: "cancelled";
  responseId: string;
}

export interface NativeVoiceResponseTerminalEvent {
  kind: "response_terminal";
  responseId: string;
  status: "completed" | "failed" | "incomplete";
}

export interface NativeVoiceReconnectedEvent {
  kind: "reconnected";
  attempt: number;
}

export type NativeVoiceEndedReason =
  | "closed_by_caller"
  | "closed_by_provider"
  | "transport_error";

export interface NativeVoiceEndedEvent {
  kind: "ended";
  reason: NativeVoiceEndedReason;
}

/** Fail-closed-but-observable outcomes: an event this session chose not to
 * act on (a replayed/duplicate wire event, or one naming a response id that
 * is no longer -- or never was -- the active one) rather than a transport or
 * validation failure. Distinct from `NativeVoiceErrorEvent`. */
export interface NativeVoiceDiagnosticEvent {
  kind: "diagnostic";
  code: "duplicate_event_ignored" | "stale_response_ignored";
  detail: Readonly<Record<string, unknown>>;
}

export interface NativeVoiceErrorEvent {
  kind: "error";
  code: string;
  message: string;
}

export type NativeVoiceDuplexEvent =
  | NativeVoiceSessionReadyEvent
  | NativeVoiceResponseStartedEvent
  | NativeVoiceAudioOutputEvent
  | NativeVoiceAudioOutputDoneEvent
  | NativeVoiceInputSpeechEvent
  | NativeVoiceInputTranscriptEvent
  | NativeVoiceToolProposalEvent
  | NativeVoiceUsageEvent
  | NativeVoiceTruncatedEvent
  | NativeVoiceCancelledEvent
  | NativeVoiceResponseTerminalEvent
  | NativeVoiceReconnectedEvent
  | NativeVoiceEndedEvent
  | NativeVoiceDiagnosticEvent
  | NativeVoiceErrorEvent;

// ---------------------------------------------------------------------------
// Session contract
// ---------------------------------------------------------------------------

export interface NativeAudioDuplexSession {
  readonly candidateId: string;
  readonly supportsInputTranscript: boolean;
  /** Adapter-owned connection identity. Media clears and playback attempts
   * are independent of the provider socket's generation. */
  getConnectionGeneration?(): number | undefined;
  /** Provider server-VAD silence window (ms) that ends an input item, if known. */
  readonly inputSilenceDurationMs?: number | undefined;
  connect(): Promise<void>;
  /** Closes the current transport (if any) and opens a fresh one via the
   * injected factory, re-sending this session's configuration. Fences every
   * event the abandoned transport still delivers afterward -- see
   * `openai-realtime-duplex-session.ts`'s `connectGeneration`. */
  reconnect(): Promise<void>;
  sendAudioFrame(frame: Uint8Array): void;
  commitInput(): void;
  clearInput(): void;
  requestResponse(promptRef?: string): void;
  /** Defer automatic responses on sessions that support explicit generation. */
  beginConfirmationInput?(signal: AbortSignal): void;
  /** `onUnresolved` reports a judgment which ended without any decision. */
  requestConfirmationDecision?(
    input: NativeConfirmationInput,
    signal: AbortSignal,
    onUnresolved?: () => void,
  ): void;
  /** What the caller was heard to say in the answer behind this decision,
   * independent of the model that chose the tool arguments. Undefined if that
   * cannot be established. Without this method nothing can be confirmed. */
  confirmationTranscript?(callId: string): Promise<string | undefined>;
  submitToolResult?(callId: string, result: VoiceToolExecutionResult): void;
  /** Gives the dialogue an outcome which answers none of its own calls. */
  relayConfirmationResult?(result: VoiceToolExecutionResult): void;
  /** A main-route recovery rebuilds context from the API. Do not flush
   * application events queued on the abandoned connection into its replacement. */
  setApplicationEventsPaused?(paused: boolean): void;
  appendApplicationEvent?(event: DurableApplicationEvent): void;
  /** Rejects (without sending anything) a `responseId` that is not the
   * currently active response -- including when omitted and no response is
   * active -- instead of forwarding a stale cancellation to the transport. */
  cancelResponse(responseId?: string): void;
  truncate(
    itemId: string,
    audioEndMs: number,
  ): Promise<NativeVoiceTruncationRecord>;
  terminate(reason?: NativeVoiceEndedReason): void;
  /** Returns an unsubscribe function. */
  onEvent(listener: (event: NativeVoiceDuplexEvent) => void): () => void;
  isConnected(): boolean;
  isTerminated(): boolean;
}

/**
 * VCS-CONTRACT-001: Causal utterance, response scheduler, and continuous
 * duplex session interfaces shared across OpenAI Realtime, Gemini Live,
 * and CallTurnCoordinator.
 */
export interface NativeVoiceInputUtteranceRef {
  readonly utteranceRef: string;
  readonly inputItemId: string;
  readonly callerLegId: string;
  readonly inputSequence: number;
  readonly startedAfterPlaybackSeq: number;
  readonly echoFiltered: boolean;
  readonly audioSha256?: string | undefined;
  readonly capturedAt: string;
}

export interface NativeVoiceCausalCallMetadata {
  readonly connectionGeneration: number;
  readonly responseId: string;
  readonly itemId: string;
  readonly callId: string;
  readonly sourceUtteranceRefs: readonly string[];
  readonly inputEpoch: number;
  readonly lastProcessedInputSequence: number;
}

export interface NativeVoiceSessionSchedulerPort {
  submitToolResultOnce(
    callId: string,
    connectionGeneration: number,
    result: VoiceToolExecutionResult,
  ): boolean;
  scheduleResponse(
    reason: "tool_batch_settled" | "application_event" | "barge_in_recovery",
  ): void;
  enqueueApplicationEvent(event: DurableApplicationEvent): void;
}

export interface VoiceAgentDuplexSession extends NativeAudioDuplexSession {
  submitToolResult(callId: string, result: VoiceToolExecutionResult): void;
  appendApplicationEvent(event: DurableApplicationEvent): void;
  getConnectionGeneration(): number;
  getLatestUtteranceRefs(): readonly NativeVoiceInputUtteranceRef[];
}
