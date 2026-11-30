import { VOICE_SPOKEN_REPLY_RULES } from "@drts/contracts";
import { VoiceMediaProviderError } from "../../media-provider";
import {
  OPENAI_REALTIME_DOCS_REF,
  OPENAI_REALTIME_MODEL_ID,
  OPENAI_REALTIME_PROTOCOL_VERSION,
  type NativeVoiceProfile,
  type RealtimeClientEvent,
  type RealtimeServerEvent,
  type RealtimeSessionConfig,
} from "./types";
import { DRTS_REALTIME_TOOLS, parseRealtimeFunctionCall, RealtimeSharedGateBridge } from "./shared-gate-bridge";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
  NativeVoiceEndedReason,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "./duplex-transport";
import type { VoiceMediaOutputFence } from "../../media/output-fence";
import type { VoiceConfirmationController } from "../../dialogue/confirmation/confirmation-controller";

/**
 * OpenAI Realtime wire-protocol implementation of the provider-neutral
 * `NativeAudioDuplexSession` contract (UV-NATIVE-001, SD §14). Protocol
 * shapes and documentation citations live in `./types.ts`
 * (`OPENAI_REALTIME_DOCS_REF`/`-SIP_REF`/`-COSTS_REF`); tool-catalog mapping
 * and barge-in fencing are reused unchanged from `./shared-gate-bridge.ts`
 * (UV-EXEC-026) rather than duplicated here.
 *
 * Only a `NativeVoiceTransportFactory` is accepted -- never a concrete
 * transport constructed in this module. Every test in
 * `tests/unit/voice-native-sip-gcp/uv-native-001.test.ts` drives this class
 * through an in-memory transport double, per that task's acceptance
 * criteria ("用本地記憶體商定的 transport 覆蓋 ..."). A real network
 * transport -- a WebSocket client able to send the `Authorization: Bearer`
 * header the documented protocol requires, which the platform `WebSocket`
 * global cannot do -- is deliberately not built here: per that same
 * acceptance text ("先沿用 repo 既有 transport 或同版本依賴"), the repo's
 * only existing WebSocket implementation (`../../server/websocket-channel.ts`)
 * is a server-side accept path, not a client; and per UV-EXEC-026's
 * `accountCapabilityVerified: false` posture (no verified OpenAI account,
 * base URL or credentials exist anywhere in this repo today, gated at
 * UV-EXEC-027/028), writing a bespoke client with no live endpoint to ever
 * verify it against would add unverifiable networking code rather than
 * tested behavior. The wiring task that acquires a verified account is
 * where a concrete `NativeVoiceTransportFactory` belongs.
 */

export class NativeVoiceSessionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "NativeVoiceSessionError";
  }
}

export interface OpenAiRealtimeDuplexSessionOptions {
  fence?: VoiceMediaOutputFence;
  confirmationController?: VoiceConfirmationController;
}

export const DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE: NativeVoiceProfile = {
  candidateId: "openai_realtime",
  provider: "openai",
  modelId: OPENAI_REALTIME_MODEL_ID,
  protocolVersion: OPENAI_REALTIME_PROTOCOL_VERSION,
  inputAudioFormat: "g711_ulaw",
  outputAudioFormat: "g711_ulaw",
  sampleRateHz: 8000,
  voice: "shimmer",
  turnDetection: {
    type: "server_vad",
    threshold: 0.5,
    prefix_padding_ms: 300,
    silence_duration_ms: 300,
  },
  accountCapabilityVerified: false,
  supportedLanguages: ["zh-TW", "en-mixed"],
  unverifiedLanguages: ["nan-TW", "hak-TW"],
};

/** Bounds `seenEventIds` so a long-lived call cannot grow it forever; a
 * replayed event this far back is no longer distinguishable from a fresh
 * one with a coincidentally reused id, which is an acceptable trade-off for
 * a bounded-memory guard against protocol replay, not a security boundary. */
const MAX_TRACKED_EVENT_IDS = 1000;

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export class OpenAiRealtimeDuplexSession implements NativeAudioDuplexSession {
  readonly candidateId = "openai_realtime" as const;

  private readonly bridge: RealtimeSharedGateBridge;
  private readonly listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
  private readonly seenEventIds: string[] = [];
  private readonly seenEventIdSet = new Set<string>();

  private transport: NativeVoiceTransportLike | undefined;
  private connectGeneration = 0;
  private clientEventSeq = 0;
  private audioSequence = 0;
  private sessionConfig: RealtimeSessionConfig;
  private sessionId: string | undefined;
  private sessionReady = false;
  private activeResponseId: string | null = null;
  /** Every response id this session has ever adopted as active, whether
   * still in flight or already concluded. Distinguishes "no `response_id`
   * has ever been seen yet" (the first sighting of a brand-new id is
   * adopted rather than treated as stale -- see `checkActiveResponse`) from
   * "the previously active response already concluded" (a later event
   * naming that same, now-closed id is correctly stale even though
   * `activeResponseId` is back to `null`). */
  private readonly knownResponseIds = new Set<string>();
  private terminated = false;

  constructor(
    private readonly transportFactory: NativeVoiceTransportFactory,
    private readonly url: string,
    private readonly authorizationToken: string,
    readonly profile: NativeVoiceProfile = DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
    options: OpenAiRealtimeDuplexSessionOptions = {},
  ) {
    this.bridge = new RealtimeSharedGateBridge(options.fence, options.confirmationController);
    this.sessionConfig = {
      modalities: ["text", "audio"],
      voice: profile.voice,
      input_audio_format: profile.inputAudioFormat,
      output_audio_format: profile.outputAudioFormat,
      turn_detection: profile.turnDetection,
      tools: DRTS_REALTIME_TOOLS,
      instructions: VOICE_SPOKEN_REPLY_RULES.join("\n"),
    };
  }

  get supportsInputTranscript(): boolean {
    return this.sessionConfig.input_audio_transcription != null;
  }

  /** Opt-in: enables the optional `input_audio_transcription` capability
   * (SD §14) before `connect()`. Mirrors the OpenAI Realtime
   * `session.input_audio_transcription` field exactly (./types.ts). */
  configureInputTranscription(model: string | null): void {
    if (this.transport) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_SESSION_ALREADY_CONNECTED",
        "Input transcription must be configured before connect().",
      );
    }
    this.sessionConfig = {
      ...this.sessionConfig,
      input_audio_transcription: model === null ? null : { model },
    };
  }

  async connect(): Promise<void> {
    this.assertNotTerminated();
    if (this.profile.accountCapabilityVerified) {
      throw new VoiceMediaProviderError(
        "voice_fixture_forbidden",
        "OpenAI Realtime duplex session has no verified production account; " +
          "real credentials and SIP trunks are gated at UV-EXEC-027 and UV-EXEC-028.",
        { candidateId: this.profile.candidateId, modelId: this.profile.modelId, docs: OPENAI_REALTIME_DOCS_REF },
      );
    }
    if (!this.authorizationToken || !this.authorizationToken.trim()) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_AUTHORIZATION_REQUIRED",
        "An authorization token is required to establish a Realtime session.",
      );
    }
    if (this.transport) return;
    await this.openTransport(++this.connectGeneration);
  }

  async reconnect(): Promise<void> {
    this.assertNotTerminated();
    const previous = this.transport;
    this.transport = undefined;
    this.sessionReady = false;
    this.activeResponseId = null;
    // Bump the generation *before* closing the previous transport: `close()`
    // may fire its "close" listener synchronously, and that listener closes
    // over the old generation -- bumping first makes it see itself as
    // already-superseded (so it does not also emit a spurious
    // "closed_by_provider" `ended` for what is actually a clean reconnect).
    const generation = ++this.connectGeneration;
    if (previous) {
      try {
        previous.close(1000, "reconnecting");
      } catch {
        // Best effort only; the abandoned transport's own events are fenced
        // by `connectGeneration` regardless of whether close() succeeds.
      }
    }
    await this.openTransport(generation);
    if (generation !== this.connectGeneration || this.terminated) return;
    this.emit({ kind: "reconnected", attempt: generation });
  }

  private async openTransport(generation: number): Promise<void> {
    const transport = this.transportFactory(this.url, this.buildHeaders());

    const opened = new Promise<void>((resolve, reject) => {
      transport.addEventListener("open", () => resolve());
      transport.addEventListener("error", (event) => {
        reject(
          new NativeVoiceSessionError(
            "NATIVE_VOICE_TRANSPORT_ERROR",
            typeof event.data === "string" ? event.data : "Native voice transport error.",
          ),
        );
      });
    });
    transport.addEventListener("message", (event) => {
      if (generation !== this.connectGeneration || this.terminated) return;
      this.handleRawMessage(event.data);
    });
    transport.addEventListener("close", () => {
      if (generation !== this.connectGeneration || this.terminated) return;
      this.transport = undefined;
      this.sessionReady = false;
      this.emit({ kind: "ended", reason: "closed_by_provider" });
    });

    await opened;
    if (generation !== this.connectGeneration || this.terminated) return;
    this.transport = transport;
    this.sendClientEvent({ type: "session.update", session: this.sessionConfig });
  }

  private buildHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.authorizationToken}`,
      "OpenAI-Beta": `realtime=${this.profile.protocolVersion}`,
    };
  }

  sendAudioFrame(frame: Uint8Array): void {
    this.assertNotTerminated();
    this.sendClientEvent({ type: "input_audio_buffer.append", audio: bytesToBase64(frame) });
  }

  commitInput(): void {
    this.assertNotTerminated();
    this.sendClientEvent({ type: "input_audio_buffer.commit" });
  }

  clearInput(): void {
    this.assertNotTerminated();
    this.sendClientEvent({ type: "input_audio_buffer.clear" });
  }

  requestResponse(): void {
    this.assertNotTerminated();
    this.sendClientEvent({
      type: "response.create",
      response: {
        modalities: ["text", "audio"],
        instructions: VOICE_SPOKEN_REPLY_RULES.join("\n"),
        voice: this.profile.voice,
        output_audio_format: this.profile.outputAudioFormat,
        tools: DRTS_REALTIME_TOOLS,
      },
    });
  }

  cancelResponse(responseId?: string): void {
    this.assertNotTerminated();
    const target = responseId ?? this.activeResponseId;
    if (!target) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_NO_ACTIVE_RESPONSE",
        "No active response to cancel.",
      );
    }
    if (target !== this.activeResponseId) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_STALE_RESPONSE_ID",
        `Response '${target}' is not the currently active response; refusing to cancel.`,
      );
    }
    this.sendClientEvent({ type: "response.cancel", response_id: target });
  }

  async truncate(itemId: string, audioEndMs: number) {
    this.assertNotTerminated();
    const record = await this.bridge.handleBargeIn(itemId, audioEndMs);
    this.sendClientEvent({
      type: "conversation.item.truncate",
      item_id: itemId,
      content_index: 0,
      audio_end_ms: audioEndMs,
    });
    this.emit({ kind: "truncated", ...record });
    return record;
  }

  terminate(reason: NativeVoiceEndedReason = "closed_by_caller"): void {
    if (this.terminated) return;
    this.terminated = true;
    const transport = this.transport;
    this.transport = undefined;
    this.sessionReady = false;
    this.activeResponseId = null;
    if (transport) {
      try {
        transport.close(1000, "terminated");
      } catch {
        // Local state has already recorded termination; a failed close on
        // an abandoned transport cannot resurrect this session.
      }
    }
    this.emit({ kind: "ended", reason });
  }

  onEvent(listener: (event: NativeVoiceDuplexEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isConnected(): boolean {
    return this.transport !== undefined && this.sessionReady;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  private assertNotTerminated(): void {
    if (this.terminated) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_SESSION_TERMINATED",
        "This native voice duplex session has already been terminated.",
      );
    }
  }

  private sendClientEvent(event: RealtimeClientEvent): void {
    if (!this.transport) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_SESSION_NOT_CONNECTED",
        "Cannot send a Realtime client event before connect() has completed.",
      );
    }
    const withId: RealtimeClientEvent = event.event_id
      ? event
      : { ...event, event_id: `cevt_${++this.clientEventSeq}` };
    this.transport.send(JSON.stringify(withId));
  }

  private emit(event: NativeVoiceDuplexEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private markSeen(eventId: string): boolean {
    if (this.seenEventIdSet.has(eventId)) return false;
    this.seenEventIdSet.add(eventId);
    this.seenEventIds.push(eventId);
    if (this.seenEventIds.length > MAX_TRACKED_EVENT_IDS) {
      const oldest = this.seenEventIds.shift();
      if (oldest !== undefined) this.seenEventIdSet.delete(oldest);
    }
    return true;
  }

  private handleRawMessage(data: unknown): void {
    if (typeof data !== "string") return;
    let event: RealtimeServerEvent;
    try {
      event = JSON.parse(data) as RealtimeServerEvent;
    } catch {
      this.emit({ kind: "error", code: "voice_native_malformed_event", message: "Received malformed JSON from the Realtime transport." });
      return;
    }
    if (!this.markSeen(event.event_id)) {
      this.emit({
        kind: "diagnostic",
        code: "duplicate_event_ignored",
        detail: { eventId: event.event_id, type: event.type },
      });
      return;
    }
    this.handleServerEvent(event);
  }

  /** `true` keeps processing; `false` means the event named a response id
   * that is not (or no longer) the active response, and a
   * `stale_response_ignored` diagnostic has already been emitted. */
  private checkActiveResponse(event: RealtimeServerEvent & { response_id: string }): boolean {
    if (event.response_id === this.activeResponseId) return true;
    if (this.activeResponseId === null && !this.knownResponseIds.has(event.response_id)) {
      // The first response-scoped event this session has ever seen for this
      // id, with no preceding `response.created` -- adopt it as active
      // rather than treat it as stale. A later event for an id that has
      // already concluded (and is therefore already in `knownResponseIds`)
      // is never re-adopted this way.
      this.activeResponseId = event.response_id;
      this.knownResponseIds.add(event.response_id);
      return true;
    }
    this.emit({
      kind: "diagnostic",
      code: "stale_response_ignored",
      detail: { responseId: event.response_id, activeResponseId: this.activeResponseId, type: event.type },
    });
    return false;
  }

  private handleServerEvent(event: RealtimeServerEvent): void {
    switch (event.type) {
      case "session.created": {
        this.sessionId = event.session.id;
        this.sessionReady = true;
        this.emit({ kind: "session_ready", sessionId: event.session.id });
        return;
      }
      case "session.updated": {
        this.sessionConfig = { ...this.sessionConfig, ...event.session };
        return;
      }
      case "response.created": {
        this.activeResponseId = event.response.id;
        this.knownResponseIds.add(event.response.id);
        this.emit({ kind: "response_started", responseId: event.response.id });
        return;
      }
      case "response.audio.delta": {
        if (!this.checkActiveResponse(event)) return;
        this.emit({
          kind: "audio_output",
          responseId: event.response_id,
          itemId: event.item_id,
          outputIndex: event.output_index,
          contentIndex: event.content_index,
          sequence: ++this.audioSequence,
          audio: base64ToBytes(event.delta),
        });
        return;
      }
      case "response.audio.done": {
        if (!this.checkActiveResponse(event)) return;
        this.emit({
          kind: "audio_output_done",
          responseId: event.response_id,
          itemId: event.item_id,
          outputIndex: event.output_index,
          contentIndex: event.content_index,
        });
        return;
      }
      case "response.function_call_arguments.done": {
        if (!this.checkActiveResponse(event)) return;
        try {
          const proposal = parseRealtimeFunctionCall(event);
          this.emit({
            kind: "tool_proposal",
            responseId: event.response_id,
            itemId: event.item_id,
            callId: event.call_id,
            proposal,
          });
        } catch (error) {
          this.emit({
            kind: "error",
            code: "voice_tool_proposal_invalid",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        if (!this.supportsInputTranscript) return;
        this.emit({ kind: "input_transcript", itemId: event.item_id, transcript: event.transcript });
        return;
      }
      case "conversation.item.input_audio_transcription.failed": {
        if (!this.supportsInputTranscript) return;
        this.emit({
          kind: "error",
          code: "voice_input_transcription_failed",
          message: event.error.message,
        });
        return;
      }
      case "response.done": {
        const responseId = event.response.id;
        if (responseId !== this.activeResponseId) {
          this.emit({
            kind: "diagnostic",
            code: "stale_response_ignored",
            detail: { responseId, activeResponseId: this.activeResponseId, type: event.type },
          });
          return;
        }
        this.activeResponseId = null;
        if (event.response.status === "cancelled") {
          this.emit({ kind: "cancelled", responseId });
        } else {
          this.emit({ kind: "response_terminal", responseId, status: event.response.status });
        }
        if (event.response.usage) {
          this.emit({
            kind: "usage",
            responseId,
            totalTokens: event.response.usage.total_tokens,
            inputTokens: event.response.usage.input_tokens,
            outputTokens: event.response.usage.output_tokens,
          });
        }
        return;
      }
      case "error": {
        this.emit({
          kind: "error",
          code: event.error.code ?? event.error.type,
          message: event.error.message,
        });
        return;
      }
      case "input_audio_buffer.speech_started":
      case "input_audio_buffer.speech_stopped":
        // Barge-in detection/truncation is driven explicitly by this
        // session's own `truncate()`/`cancelResponse()` callers (UV-NATIVE-002
        // wires the actual caller-audio trigger); this session does not
        // infer it from VAD events on its own.
        return;
      default:
        return;
    }
  }
}
