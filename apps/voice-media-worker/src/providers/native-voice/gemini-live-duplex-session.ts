import {
  buildProviderToolCatalog,
  parseVoiceProviderToolCall,
  type DurableApplicationEvent,
  type VoiceToolExecutionResult,
  type VoiceVerificationMethod,
} from "@drts/contracts";

import { muLawToPcm16, pcm16ToMuLaw } from "../../media/audio-codec";
import {
  isInLocalOutputClear,
  watchOutboundAudioTransmission,
} from "../../media/output-fence";
import { BookingTimingIntentTracker } from "./booking-timing-intent";
import { ImmediateBookingQuestionGuard } from "./immediate-booking-question";
import {
  buildMainDialogueSystemInstructions,
  type VoiceClock,
} from "./current-time-context";
import type {
  NativeAudioDuplexSession,
  NativeConfirmationInput,
  NativeVoiceDuplexEvent,
  NativeVoiceEndedReason,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "./duplex-transport";
import { spokenEventPrompt } from "./spoken-event-prompts";
import type { NativeVoiceTruncationRecord } from "./types";

const INPUT_MIME = "audio/pcm;rate=16000";
const OUTPUT_MIME = "audio/pcm;rate=24000";
const MAX_TOOL_CALLS = 512;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const EMPTY_TURN_GRACE_MS = 3_000;
const EMPTY_TURN_PROMPT =
  "[EMPTY_TURN] 請依目前進度立即用語音回應來電者。這是系統提醒，不是來電者的答覆，不代表同意、拒絕或更正。不要呼叫 respond_to_confirmation。";

// The transcription is sent independently of the tool call and the end of
// the turn, and the provider may omit the mark at its end. Without that mark
// a pause proves nothing: 好 may still be followed by 不要. Then use the whole
// limit, and only a text which has not changed for the last part of it.
const TRANSCRIPT_LIMIT_MS = 2_500;
const TRANSCRIPT_PAUSE_MS = 800;
const TRANSCRIPT_FINISHED_PAUSE_MS = 200;
const MAX_TRANSCRIPT_CHARS = 500;
const CALLER_SPEECH_RMS_THRESHOLD = 400;

type JsonObject = Record<string, unknown>;

interface Connection {
  generation: number;
  transport: NativeVoiceTransportLike;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  deadline: ReturnType<typeof setTimeout>;
  setupSent: boolean;
  sessionReady: boolean;
}

export interface GeminiLiveSessionOptions {
  url: string;
  headers: Readonly<Record<string, string>>;
  model: string;
  voice: string;
  /** Optional async OAuth access-token resolver (e.g. Cloud Run metadata server)
   * invoked on every `connect()` / `reconnect()` to attach `Authorization`. */
  getAccessToken?: (signal?: AbortSignal) => Promise<string>;
  /** Currently-deliverable identity-verification methods (apps/api's
   * `availableVoiceIdentityMethods`, surfaced over the wire today via
   * `VoiceApiClient.admitPbxCall`'s `availableVerificationMethods` field)
   * this session's general (non-isolated) setup should advertise via
   * `begin_identity_verification`'s `method` enum -- narrowed or, if
   * empty, the tool removed entirely; see `buildProviderToolCatalog`'s own
   * doc. Omitted (every composition caller today) keeps the static enum,
   * unchanged. Never applied to an isolated confirmation-only setup,
   * which already filters to `respond_to_confirmation` alone. */
  availableVerificationMethods?: readonly VoiceVerificationMethod[];
  /** Optional clock invoked on each main-dialogue setup/reconnect to inject
   * current `Asia/Taipei` time context. Never used for isolated confirmation
   * setups. Defaults to `() => new Date()`. */
  now?: VoiceClock;
  /** Opt-in flag to send `inputAudioTranscription: {}` on the main dialogue
   * socket. Defaults to `false`. DEV-5 Runs #37 and #38 closed with WebSocket
   * `1011` / HTTP `500` / gRPC `13` (`INTERNAL`) when enabled, while Runs #36
   * and #39 did not when omitted (correlation only, not proven causal). When
   * omitted (`false`), `ImmediateBookingQuestionGuard` (N1-N4) guards
   * `prepare_booking(on_demand)` without relying on transcripts. When `true`,
   * `BookingTimingIntentTracker` (R1-R4) applies instead (N5). Isolated
   * confirmation sockets always enable `inputAudioTranscription: {}`. */
  enableMainDialogueInputTranscription?: boolean;
}

/**
 * Gemini Live BidiGenerateContent with automatic server VAD. The caller
 * supplies the authorized transport and model. Both sides of the PBX
 * interface use G.711 μ-law at 8 kHz.
 */
export class GeminiLiveDuplexSession implements NativeAudioDuplexSession {
  readonly candidateId = "gemini_live";
  readonly supportsInputTranscript = false;
  private readonly listeners = new Set<
    (event: NativeVoiceDuplexEvent) => void
  >();
  private readonly toolCalls = new Map<string, string | null>();
  private readonly turnToolCallIds = new Set<string>();
  private readonly bookingTimingIntent = new BookingTimingIntentTracker();
  private readonly immediateBookingQuestion =
    new ImmediateBookingQuestionGuard();
  private readonly proposalClearedConfirmationCallIds = new Map<
    string,
    number
  >();
  private readonly isolatedClearedConfirmationCallIds = new Map<
    string,
    number
  >();
  private clearedFallbackRelay: {
    result: VoiceToolExecutionResult;
    throughGeneration: number;
  } | null = null;
  private clearedFallbackRelayToken = 0;
  private directCallerInSpeech = false;
  private emittingSessionReady = false;
  private routeFrameStage:
    | "idle"
    | "sent"
    | "vad_speech"
    | "vad_speech_cleared" = "idle";
  private routeFrameToken = 0;
  private connection: Connection | null = null;
  private pendingConnect: Promise<void> | null = null;
  private connectAbort: AbortController | null = null;
  private terminated = false;
  private reconnects = 0;
  private nextConnection = 0;
  private nextResponse = 0;
  private sequence = 0;
  private responseId: string | null = null;
  private mutedTurn = false;
  private emittedAudio = false;
  private audioDone = false;
  private receivedToolCall = false;
  private canNudge: (() => boolean) | undefined;
  private onNudge: (() => void) | undefined;
  private nudgeTimer: ReturnType<typeof setTimeout> | undefined;
  private nudgeHeld = false;
  private consecutiveNudges = 0;
  private previousInput: number | undefined;
  private outputSum = 0;
  private outputCount = 0;
  // Only a fresh, single-input Live connection can resolve a confirmation.
  // Continuous-stream tool IDs identify outputs, never the triggering input.
  private isolatedInstructions: string | undefined;
  private isolatedInputSent = false;
  private isolatedTurnEnded = false;
  // Only kept in memory for this one answer. Never log or forward it.
  private isolatedTranscript = { text: "", finished: false };
  private onIsolatedTranscript: (() => void) | undefined;
  private evaluation:
    | {
        close: (report?: boolean) => void;
        callId: string;
        transcript: () => Promise<string | undefined>;
        submit?: (result: VoiceToolExecutionResult, relay: boolean) => void;
      }
    | undefined;

  constructor(
    private readonly createTransport: NativeVoiceTransportFactory,
    private readonly options: GeminiLiveSessionOptions,
  ) {}

  connect(): Promise<void> {
    if (this.terminated)
      return Promise.reject(new Error("Gemini Live session ended"));
    if (this.connection) return this.connection.ready;
    if (this.pendingConnect) return this.pendingConnect;

    if (!this.options.getAccessToken) {
      return this.openConnection(this.options.headers);
    }

    const abortController = new AbortController();
    this.connectAbort = abortController;
    const pending = this.connectWithFreshToken(
      this.options.getAccessToken,
      abortController,
    );
    this.pendingConnect = pending;
    return pending;
  }

  private async connectWithFreshToken(
    getAccessToken: (signal?: AbortSignal) => Promise<string>,
    abortController: AbortController,
  ): Promise<void> {
    try {
      const token = (await getAccessToken(abortController.signal)).trim();
      if (!token) {
        throw new Error("Gemini Live access token must not be empty");
      }
      if (this.terminated || abortController.signal.aborted) {
        throw new Error("Gemini Live session ended");
      }
      return await this.openConnection({
        ...this.options.headers,
        Authorization: `Bearer ${token}`,
      });
    } finally {
      if (this.connectAbort === abortController) {
        this.connectAbort = null;
        this.pendingConnect = null;
      }
    }
  }

  private openConnection(
    headers: Readonly<Record<string, string>>,
  ): Promise<void> {
    let transport: NativeVoiceTransportLike;
    try {
      transport = this.createTransport(this.options.url, headers);
    } catch {
      return Promise.reject(new Error("Gemini Live transport could not open"));
    }

    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const connection: Connection = {
      generation: ++this.nextConnection,
      transport,
      ready,
      resolveReady,
      rejectReady,
      setupSent: false,
      sessionReady: false,
      deadline: setTimeout(
        () => this.fail(connection, "Gemini Live setup timed out"),
        10_000,
      ),
    };
    this.connection = connection;
    transport.addEventListener("open", () => this.sendSetup(connection));
    transport.addEventListener("message", (event) =>
      this.receive(connection, event.data),
    );
    transport.addEventListener("close", () => {
      if (this.connection === connection) this.disconnect("closed_by_provider");
    });
    transport.addEventListener("error", () =>
      this.fail(connection, "Gemini Live transport failed"),
    );
    return ready;
  }

  async reconnect(): Promise<void> {
    if (this.terminated) throw new Error("Gemini Live session ended");
    this.disconnect();
    const attempt = ++this.reconnects;
    await this.connect();
    // A token refresh wraps connection.ready in another promise. Use the
    // live attempt to exclude superseded reconnects on both auth paths.
    if (attempt === this.reconnects && this.isConnected())
      this.emit({ kind: "reconnected", attempt });
  }

  isConnected(): boolean {
    return this.connection?.sessionReady ?? false;
  }

  getConnectionGeneration(): number | undefined {
    return this.connection?.sessionReady
      ? this.connection.generation
      : undefined;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  onEvent(listener: (event: NativeVoiceDuplexEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  sendAudioFrame(frame: Uint8Array): void {
    if (!frame.length) {
      if (
        !this.isolatedInstructions &&
        this.canNudge &&
        !this.emittingSessionReady
      ) {
        this.clearRouteFrameObservation();
      }
      return;
    }
    const samples = muLawToPcm16(frame);
    const data = Buffer.alloc(samples.length * 4);
    let offset = 0;
    let previousInput = this.previousInput;
    for (const sample of samples) {
      data.writeInt16LE(
        Math.round(((previousInput ?? sample) + sample) / 2),
        offset,
      );
      data.writeInt16LE(sample, offset + 2);
      previousInput = sample;
      offset += 4;
    }
    const connection = this.connection;
    this.send({
      realtimeInput: {
        audio: { mimeType: INPUT_MIME, data: data.toString("base64") },
      },
    });
    if (this.connection === connection) {
      this.previousInput = previousInput;
      if (!this.isolatedInstructions) {
        const hasNonZeroSample = samples.some((sample) => sample !== 0);
        if (!this.canNudge) {
          const isSpeech =
            hasNonZeroSample &&
            audibleLevel(samples) >= CALLER_SPEECH_RMS_THRESHOLD;
          if (isSpeech) {
            if (!this.directCallerInSpeech) {
              this.directCallerInSpeech = true;
              this.immediateBookingQuestion.noteCallerSpeech();
            }
          } else {
            this.directCallerInSpeech = false;
          }
        } else if (!this.emittingSessionReady) {
          this.armRouteFrameObservation();
        }
      }
    }
  }

  commitInput(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
    this.previousInput = undefined;
    this.directCallerInSpeech = false;
    this.clearRouteFrameObservation();
  }

  clearInput(): void {
    throw new Error("Gemini Live has already received streamed input");
  }

  requestResponse(): void {
    throw new Error(
      "Gemini Live starts responses through voice activity detection",
    );
  }

  // Opt in only on the main call. A confirmation child has no dialogue
  // to resume. The route owns caller VAD, readback and media ownership.
  enableEmptyTurnRecovery(canNudge: () => boolean, onNudge?: () => void): void {
    this.canNudge = canNudge;
    this.onNudge = onNudge;
  }

  /** Route-facing hook for non-echo caller speech boundaries. Strictly scoped
   * to `bookingTimingIntent` so `immediateBookingQuestion` and `noteRouteBargeIn`
   * are never double-counted. */
  enableCallerSpeechBoundaries(): void {
    if (this.isolatedInstructions) return;
    this.bookingTimingIntent.enableExternalSpeechBoundaries();
  }

  noteCallerSpeechStarted(): void {
    if (this.isolatedInstructions) return;
    this.bookingTimingIntent.noteCallerSpeechStarted();
  }

  noteCallerSpeechEnded(verified = true): void {
    if (this.isolatedInstructions) return;
    this.bookingTimingIntent.noteCallerSpeechEnded(verified);
  }

  // The provider can close an empty turn in a mid-sentence pause and then
  // never answer the rest. Caller speech defers the prompt, it does not
  // settle it. Only model output or another prompt does.
  holdEmptyTurnNudge(): void {
    this.holdNudgeInternal();
    if (
      this.isolatedInstructions ||
      !this.canNudge ||
      !this.connection?.sessionReady ||
      this.emittingSessionReady
    ) {
      return;
    }
    if (isInLocalOutputClear()) {
      if (this.routeFrameStage === "vad_speech") {
        this.routeFrameStage = "vad_speech_cleared";
      } else {
        this.clearRouteFrameObservation();
      }
      return;
    }
    if (this.routeFrameStage === "sent") {
      this.routeFrameStage = "vad_speech";
    }
  }

  private clearRouteFrameObservation(): void {
    this.routeFrameStage = "idle";
    this.routeFrameToken += 1;
  }

  private armRouteFrameObservation(): void {
    const token = ++this.routeFrameToken;
    this.routeFrameStage = "sent";
    queueMicrotask(() => {
      if (this.routeFrameToken === token) {
        this.routeFrameStage = "idle";
      }
    });
  }

  private noteRouteBargeIn(): void {
    if (
      this.isolatedInstructions ||
      !this.canNudge ||
      !this.connection?.sessionReady ||
      this.emittingSessionReady
    ) {
      return;
    }
    if (
      this.routeFrameStage === "vad_speech" ||
      this.routeFrameStage === "vad_speech_cleared"
    ) {
      this.clearRouteFrameObservation();
      this.immediateBookingQuestion.noteCallerSpeech();
    }
  }

  private holdNudgeInternal(): void {
    if (!this.nudgeTimer) return;
    this.cancelEmptyTurnNudge();
    this.nudgeHeld = true;
  }

  /** The caller's utterance has ended. Restart the full grace period. */
  resumeEmptyTurnNudge(): void {
    this.clearRouteFrameObservation();
    if (!this.nudgeHeld) return;
    this.nudgeHeld = false;
    this.scheduleEmptyTurnNudge();
  }

  private cancelEmptyTurnNudge(): void {
    this.nudgeHeld = false;
    clearTimeout(this.nudgeTimer);
    this.nudgeTimer = undefined;
  }

  // Only output from the model breaks a run of empty turns. A caller
  // repeating their request must not give a silent model unlimited retries.
  private noteModelOutput(): void {
    this.cancelEmptyTurnNudge();
    this.consecutiveNudges = 0;
  }

  private scheduleEmptyTurnNudge(): void {
    const connection = this.connection;
    if (!connection || this.nudgeTimer || !this.canNudge?.()) return;
    // Coalesce adjacent empty boundaries. Even after two prompts, wait
    // for a possible second half of the response before failing the wire.
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = undefined;
      if (connection !== this.connection || !this.canNudge?.()) return;
      if (this.consecutiveNudges >= 2) {
        this.fail(connection, "Gemini Live returned repeated empty turns");
        return;
      }
      this.consecutiveNudges++;
      this.onNudge?.();
      try {
        this.sendClientText(EMPTY_TURN_PROMPT, true);
      } catch {
        // send() already failed this connection. Never replay on recovery.
      }
    }, EMPTY_TURN_GRACE_MS);
  }

  /** `onUnresolved` reports a judgment which ended without any decision,
   * unless this connection itself is going away. */
  requestConfirmationDecision(
    input: NativeConfirmationInput,
    signal: AbortSignal,
    onUnresolved?: () => void,
  ): void {
    signal.throwIfAborted();
    const parent = this.connection;
    if (
      !parent?.sessionReady ||
      this.isolatedInstructions ||
      !input.audio.length
    )
      throw new Error("Gemini confirmation input unavailable");
    this.evaluation?.close(false);
    // Reuse the configured endpoint, model, token refresh and PCM encoder.
    // No previous turns, session resumption, acoustic history or other tools.
    const child = new GeminiLiveDuplexSession((url, headers) => {
      const transport = this.createTransport(url, headers);
      if (transport === parent.transport)
        throw new Error("Expected a fresh Live connection");
      return transport;
    }, this.options);
    child.isolatedInstructions = input.instructions;
    const callId = `confirmation_${input.requestId}`;
    const proposalCancel = new AbortController();
    const active = AbortSignal.any([signal, proposalCancel.signal]);
    let submitted = false;
    const close = (report = true) => {
      const evaluation = this.evaluation;
      if (evaluation?.close !== close) return;
      this.evaluation = undefined;
      clearTimeout(deadline);
      signal.removeEventListener("abort", expire);
      if (!submitted) proposalCancel.abort();
      child.terminate();
      if (report && !evaluation.submit) onUnresolved?.();
    };
    const expire = () => close();
    const deadline = setTimeout(expire, 10_000);
    signal.addEventListener("abort", expire, { once: true });
    this.evaluation = {
      callId,
      close,
      transcript: () => child.awaitIsolatedTranscript(active),
    };
    const current = () =>
      this.evaluation?.close === close &&
      this.connection === parent &&
      !signal.aborted &&
      child.isConnected();
    child.onEvent((event) => {
      if (
        event.kind === "error" ||
        event.kind === "ended" ||
        event.kind === "cancelled" ||
        event.kind === "response_terminal"
      ) {
        close();
        return;
      }
      if (event.kind !== "tool_proposal") return;
      const evaluation = this.evaluation;
      if (
        !current() ||
        !evaluation ||
        evaluation.submit ||
        event.proposal.name !== "respond_to_confirmation"
      ) {
        close();
        return;
      }
      const wireId = event.callId.slice(event.callId.indexOf(":") + 1);
      const isConfirmationCurrent = () =>
        current() && child.toolCalls.get(wireId) === "respond_to_confirmation";
      evaluation.submit = (result, relay) => {
        try {
          if (!isConfirmationCurrent())
            throw new Error("Gemini Live tool call is no longer active");
          submitted = true;
          child.submitToolResult(event.callId, result);
          if (relay && this.connection === parent)
            this.relayConfirmationResultInternal(result, true);
        } finally {
          close();
        }
      };
      if (
        event.proposal.args.decision === "reject" ||
        event.proposal.args.decision === "correct"
      ) {
        if (this.options.enableMainDialogueInputTranscription) {
          this.bookingTimingIntent.clearSpeechFallback();
        } else {
          this.immediateBookingQuestion.clearRecord();
          this.recordIsolatedProposalClearedConfirmation(
            callId,
            this.immediateBookingQuestion.getGeneration(),
          );
        }
      }
      this.emit({
        ...event,
        callId,
        responseId: `${input.requestId}:${event.responseId}`,
        confirmationRequestId: input.requestId,
        isConfirmationCurrent,
        confirmationSignal: active,
      });
    });
    void child
      .connect()
      .then(() => {
        if (!current()) return close();
        child.send({ realtimeInput: { activityStart: {} } });
        child.sendAudioFrame(input.audio);
        child.send({ realtimeInput: { activityEnd: {} } });
        child.isolatedInputSent = true;
      })
      .catch(expire);
  }

  /** What the caller was heard to say in the answer behind this decision,
   * from the provider's input transcription rather than from the model that
   * chose the tool arguments. Undefined if that cannot be established. */
  async confirmationTranscript(callId: string): Promise<string | undefined> {
    return callId === this.evaluation?.callId
      ? this.evaluation.transcript()
      : undefined;
  }

  private awaitIsolatedTranscript(
    signal: AbortSignal,
  ): Promise<string | undefined> {
    return new Promise((resolve) => {
      let pause: ReturnType<typeof setTimeout> | undefined;
      const finish = (text?: string) => {
        clearTimeout(pause);
        clearTimeout(limit);
        signal.removeEventListener("abort", abandon);
        this.onIsolatedTranscript = undefined;
        resolve(text);
      };
      const abandon = () => finish();
      let settled: string | undefined;
      const limit = setTimeout(() => finish(settled), TRANSCRIPT_LIMIT_MS);
      const check = () => {
        const { text, finished } = this.isolatedTranscript;
        clearTimeout(pause);
        settled = undefined;
        if (text.trim())
          pause = setTimeout(
            () => {
              settled = text;
              if (finished) finish(text);
            },
            finished ? TRANSCRIPT_FINISHED_PAUSE_MS : TRANSCRIPT_PAUSE_MS,
          );
      };
      if (signal.aborted) return abandon();
      signal.addEventListener("abort", abandon, { once: true });
      this.onIsolatedTranscript = check;
      check();
    });
  }

  private recordMainProposalClearedConfirmation(
    callId: string,
    generation: number,
  ): void {
    // Strictly bounded by MAX_TOOL_CALLS (512) per connection via `this.toolCalls`
    // and cleared on disconnect()/terminate(), so no pending decision is evicted.
    this.proposalClearedConfirmationCallIds.set(callId, generation);
  }

  private recordIsolatedProposalClearedConfirmation(
    callId: string,
    generation: number,
  ): void {
    this.isolatedClearedConfirmationCallIds.set(callId, generation);
    if (this.isolatedClearedConfirmationCallIds.size > MAX_TOOL_CALLS) {
      for (const existingCallId of this.isolatedClearedConfirmationCallIds.keys()) {
        if (existingCallId !== this.evaluation?.callId) {
          this.isolatedClearedConfirmationCallIds.delete(existingCallId);
          break;
        }
      }
    }
  }

  private consumeProposalClearedConfirmation(
    callId: string,
  ): number | undefined {
    const mainGeneration = this.proposalClearedConfirmationCallIds.get(callId);
    if (mainGeneration !== undefined) {
      this.proposalClearedConfirmationCallIds.delete(callId);
      return mainGeneration;
    }
    const isolatedGeneration =
      this.isolatedClearedConfirmationCallIds.get(callId);
    if (isolatedGeneration !== undefined) {
      this.isolatedClearedConfirmationCallIds.delete(callId);
      return isolatedGeneration;
    }
    return undefined;
  }

  private armClearedFallbackRelay(
    result: VoiceToolExecutionResult,
    throughGeneration: number,
  ): void {
    const token = ++this.clearedFallbackRelayToken;
    this.clearedFallbackRelay = { result, throughGeneration };
    queueMicrotask(() => {
      if (this.clearedFallbackRelayToken === token) {
        this.clearedFallbackRelay = null;
      }
    });
  }

  /** Give the continuing call the actual result as context, never as a
   * response to an unrelated function on that socket. */
  relayConfirmationResult(result: VoiceToolExecutionResult): void {
    this.relayConfirmationResultInternal(result, false);
  }

  private relayConfirmationResultInternal(
    result: VoiceToolExecutionResult,
    skipImmediateClear: boolean,
  ): void {
    let throughGeneration: number | undefined;
    if (this.clearedFallbackRelay?.result === result) {
      throughGeneration = this.clearedFallbackRelay.throughGeneration;
      this.clearedFallbackRelay = null;
    }
    if (
      !skipImmediateClear &&
      !this.isolatedInstructions &&
      result.tool === "respond_to_confirmation" &&
      isConfirmationRejectedOrCorrected(result)
    ) {
      if (this.options.enableMainDialogueInputTranscription) {
        this.bookingTimingIntent.clearSpeechFallback();
      }
      this.immediateBookingQuestion.clearRecord(throughGeneration);
    }
    this.sendClientText(
      `[CONFIRMATION_RESULT] ${JSON.stringify(result)}`,
      true,
    );
  }

  cancelResponse(responseId = this.responseId): void {
    this.noteRouteBargeIn();
    if (!responseId || responseId !== this.responseId || this.mutedTurn) {
      throw new Error("Gemini Live response is no longer active");
    }
    // Server VAD cancels generation when the caller audio arrives. Fence
    // buffered chunks locally until Gemini reports the turn boundary.
    this.muteCurrentTurn();
  }

  async truncate(): Promise<NativeVoiceTruncationRecord> {
    this.noteRouteBargeIn();
    throw new Error("Gemini Live has no timed output truncation");
  }

  sendToolResponse(callId: string, response: JsonObject): void {
    this.sendToolResponseInternal(callId, response, false);
  }

  private sendToolResponseInternal(
    callId: string,
    response: JsonObject,
    skipImmediateClear: boolean,
  ): void {
    const prefix = `${this.connection?.generation}:`;
    if (!this.connection?.sessionReady || !callId.startsWith(prefix)) {
      throw new Error("Gemini Live tool call is no longer active");
    }
    const wireId = callId.slice(prefix.length);
    const name = this.toolCalls.get(wireId);
    if (!name) throw new Error("Gemini Live tool call is no longer active");
    const clearedAtGeneration = this.consumeProposalClearedConfirmation(callId);
    if (
      !skipImmediateClear &&
      !this.isolatedInstructions &&
      name === "respond_to_confirmation" &&
      isConfirmationRejectedOrCorrected(response)
    ) {
      if (this.options.enableMainDialogueInputTranscription) {
        this.bookingTimingIntent.clearSpeechFallback();
      }
      this.immediateBookingQuestion.clearRecord(clearedAtGeneration);
    }
    this.toolCalls.set(wireId, null);
    this.send({
      toolResponse: { functionResponses: [{ id: wireId, name, response }] },
    });
  }

  /** Only an isolated decision can be answered without telling the main
   * dialogue, when the route asks the caller again instead. */
  submitToolResult(
    callId: string,
    result: VoiceToolExecutionResult,
    relay = true,
  ): void {
    const clearedAtGeneration = this.consumeProposalClearedConfirmation(callId);
    const isRejectedOrCorrected =
      !this.isolatedInstructions &&
      result.tool === "respond_to_confirmation" &&
      isConfirmationRejectedOrCorrected(result);
    if (isRejectedOrCorrected) {
      this.immediateBookingQuestion.clearRecord(clearedAtGeneration);
    }
    const fallbackGeneration =
      clearedAtGeneration ?? this.immediateBookingQuestion.getGeneration();
    if (callId === this.evaluation?.callId) {
      try {
        this.evaluation.submit?.(result, relay);
      } catch (error) {
        if (relay && isRejectedOrCorrected) {
          this.armClearedFallbackRelay(result, fallbackGeneration);
        }
        throw error;
      }
      return;
    }
    try {
      this.sendToolResponseInternal(
        callId,
        result as unknown as JsonObject,
        true,
      );
    } catch (error) {
      if (relay && isRejectedOrCorrected) {
        this.armClearedFallbackRelay(result, fallbackGeneration);
      }
      throw error;
    }
  }

  appendApplicationEvent(event: DurableApplicationEvent): void {
    if (!this.connection?.sessionReady) return;
    const prompt = spokenEventPrompt(event.event_type);
    if (prompt) this.cancelEmptyTurnNudge();
    this.sendClientText(
      prompt ??
        `[APPLICATION_EVENT:${event.event_type}] ${JSON.stringify(event.public_projection)}`,
      prompt !== undefined,
    );
  }

  private sendClientText(text: string, turnComplete: boolean): void {
    this.send({
      clientContent: {
        turns: [{ role: "user", parts: [{ text }] }],
        turnComplete,
      },
    });
  }

  terminate(reason: NativeVoiceEndedReason = "closed_by_caller"): void {
    if (this.terminated) return;
    this.terminated = true;
    this.directCallerInSpeech = false;
    this.emittingSessionReady = false;
    this.clearRouteFrameObservation();
    this.proposalClearedConfirmationCallIds.clear();
    this.isolatedClearedConfirmationCallIds.clear();
    this.clearedFallbackRelay = null;
    this.clearedFallbackRelayToken += 1;
    this.bookingTimingIntent.reset();
    this.immediateBookingQuestion.reset();
    this.disconnect(reason);
  }

  private emit(event: NativeVoiceDuplexEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private sendSetup(connection: Connection): void {
    if (this.connection !== connection || connection.setupSent) return;
    connection.setupSent = true;
    try {
      const functionDeclarations = buildProviderToolCatalog(
        this.isolatedInstructions
          ? { enabledTools: new Set(["respond_to_confirmation"]) }
          : this.options.availableVerificationMethods
            ? {
                availableVerificationMethods:
                  this.options.availableVerificationMethods,
              }
            : undefined,
      ).map(({ name, description, parameters }) => ({
        name,
        description,
        parametersJsonSchema: parameters,
      }));
      connection.transport.send(
        JSON.stringify({
          setup: {
            model: this.options.model,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: this.options.voice },
                },
              },
            },
            systemInstruction: {
              parts: [
                {
                  text:
                    this.isolatedInstructions ??
                    buildMainDialogueSystemInstructions(this.options.now),
                },
              ],
            },
            ...(this.isolatedInstructions
              ? {
                  realtimeInputConfig: {
                    automaticActivityDetection: { disabled: true },
                  },
                  inputAudioTranscription: {},
                }
              : this.options.enableMainDialogueInputTranscription
                ? { inputAudioTranscription: {} }
                : {}),
            tools: [{ functionDeclarations }],
          },
        }),
      );
    } catch {
      this.fail(connection, "Gemini Live setup could not be sent");
    }
  }

  private send(message: JsonObject): void {
    const connection = this.connection;
    if (!connection?.sessionReady)
      throw new Error("Gemini Live setup is not complete");
    try {
      connection.transport.send(JSON.stringify(message));
    } catch {
      this.fail(connection, "Gemini Live message could not be sent");
      throw new Error("Gemini Live message could not be sent");
    }
  }

  private receive(connection: Connection, wire: unknown): void {
    if (this.connection !== connection) return;
    try {
      const json = decodeMessage(wire);
      if (!json) throw new Error("Invalid Gemini Live message");
      const message = asObject(JSON.parse(json));
      if (!message) throw new Error("Invalid Gemini Live message");
      if (!connection.sessionReady) {
        const setup = asObject(message.setupComplete);
        if (!connection.setupSent || !setup) return;
        connection.sessionReady = true;
        clearTimeout(connection.deadline);
        connection.resolveReady();
        this.emittingSessionReady = true;
        try {
          this.emit({
            kind: "session_ready",
            sessionId:
              typeof setup.sessionId === "string"
                ? setup.sessionId
                : `gemini-live-${this.reconnects}`,
          });
        } finally {
          this.emittingSessionReady = false;
          this.clearRouteFrameObservation();
        }
        return;
      }

      if (!this.isolatedInstructions) {
        this.clearRouteFrameObservation();
      }

      if (
        this.isolatedInstructions &&
        ((!this.isolatedInputSent &&
          (message.toolCall ||
            message.serverContent ||
            message.inputTranscription)) ||
          message.toolCallCancellation ||
          asObject(message.serverContent)?.interrupted)
      ) {
        this.disconnect("closed_by_provider");
        return;
      }
      if (asObject(message.goAway)) {
        this.disconnect("closed_by_provider");
        return;
      }
      const cancellation = asObject(message.toolCallCancellation);
      const cancelledIds = new Set<string>();
      if (Array.isArray(cancellation?.ids)) {
        for (const id of cancellation.ids) {
          if (typeof id === "string") {
            cancelledIds.add(id);
            if (this.toolCalls.has(id)) this.toolCalls.set(id, null);
          }
        }
      }
      const content = asObject(message.serverContent);
      const inputTranscription =
        asObject(content?.inputTranscription) ??
        asObject(message.inputTranscription);
      if (this.isolatedInstructions)
        this.receiveIsolatedTranscript(inputTranscription);
      else if (
        inputTranscription &&
        this.options.enableMainDialogueInputTranscription
      )
        this.receiveMainDialogueTranscript(inputTranscription);
      if (content?.interrupted === true) {
        this.muteCurrentTurn();
      }
      const calls = asObject(message.toolCall)?.functionCalls;
      const toolBlock = Array.isArray(calls)
        ? this.receiveTools(connection, calls, cancelledIds)
        : {
            blockedImmediateBooking: false,
            blockedTranscriptFallbackBooking: false,
          };
      const parts = asObject(content?.modelTurn)?.parts;
      if (Array.isArray(parts))
        this.receiveAudio(
          connection,
          parts,
          toolBlock.blockedImmediateBooking,
          toolBlock.blockedTranscriptFallbackBooking,
        );
      if (this.connection !== connection) return;
      // turnComplete may wait for the assumed end of the playback.
      if (content?.generationComplete === true) this.finishAudio();
      if (this.connection !== connection) return;
      if (!this.mutedTurn) this.receiveUsage(asObject(message.usageMetadata));
      if (this.connection === connection && content?.turnComplete === true) {
        if (this.isolatedInstructions) this.finishIsolatedTurn();
        else this.finishTurn();
      }
    } catch {
      this.fail(connection, "Invalid Gemini Live message");
    }
  }

  // Gemini ends the turn within milliseconds of the function call, long
  // before the API can answer it. That boundary completes the decision. It
  // does not withdraw it. A turn without a call has nothing left to wait for.
  private finishIsolatedTurn(): void {
    if (!this.toolCalls.size || this.isolatedTurnEnded) {
      this.disconnect("closed_by_provider");
      return;
    }
    this.isolatedTurnEnded = true;
  }

  private receiveIsolatedTranscript(transcription: JsonObject | null): void {
    if (!transcription) return;
    const heard = this.isolatedTranscript;
    if (typeof transcription.text === "string")
      heard.text = (heard.text + transcription.text).slice(
        0,
        MAX_TRANSCRIPT_CHARS,
      );
    heard.finished = transcription.finished === true;
    this.onIsolatedTranscript?.();
  }

  private receiveMainDialogueTranscript(transcription: JsonObject): void {
    this.bookingTimingIntent.recordChunk(
      typeof transcription.text === "string" ? transcription.text : "",
      transcription.finished === true,
    );
  }

  private startTurn(): string {
    if (this.responseId) return this.responseId;
    const responseId = `gemini-response-${++this.nextResponse}`;
    this.responseId = responseId;
    this.emit({ kind: "response_started", responseId });
    return responseId;
  }

  private receiveTools(
    connection: Connection,
    calls: unknown[],
    cancelledIds?: ReadonlySet<string>,
  ): {
    blockedImmediateBooking: boolean;
    blockedTranscriptFallbackBooking: boolean;
  } {
    if (
      this.isolatedInstructions &&
      (calls.length !== 1 || this.toolCalls.size)
    ) {
      this.disconnect("closed_by_provider");
      return {
        blockedImmediateBooking: false,
        blockedTranscriptFallbackBooking: false,
      };
    }
    // Even a rejected or replayed call is activity. It may never
    // generate a responseId or a tool_proposal event.
    if (calls.length && !this.mutedTurn) {
      this.receivedToolCall = true;
      this.noteModelOutput();
    }
    let blockedImmediateBooking = false;
    let blockedTranscriptFallbackBooking = false;
    for (const raw of calls) {
      if (this.connection !== connection || this.mutedTurn)
        return {
          blockedImmediateBooking,
          blockedTranscriptFallbackBooking,
        };
      const call = asObject(raw);
      const id = call?.id;
      // Validate before adding the generation prefix, which would hide
      // leading whitespace from the route's opaque ID check.
      const validId =
        typeof id === "string" &&
        id.length > 0 &&
        id.trim() === id &&
        `${connection.generation}:${id}`.length <= 155;
      const result = parseVoiceProviderToolCall(call?.name, call?.args ?? {});
      if (!validId || !result.success) {
        this.emit({
          kind: "error",
          code: "voice_tool_proposal_invalid",
          message: "Invalid Gemini Live tool call",
        });
        if (
          !result.success &&
          result.feedback &&
          validId &&
          !cancelledIds?.has(id) &&
          this.connection === connection &&
          !this.mutedTurn &&
          !this.isolatedInstructions &&
          !this.toolCalls.has(id) &&
          this.toolCalls.size < MAX_TOOL_CALLS
        ) {
          this.toolCalls.set(id, null);
          if (
            !this.options.enableMainDialogueInputTranscription &&
            isScheduledPrepareBookingAttempt(call?.name, call?.args)
          ) {
            this.immediateBookingQuestion.clearRecord();
          }
          // Gemini Live BidiGenerateContent FunctionResponse requires `name`
          // to match the provider's FunctionCall.name. Echo the wire name ONLY
          // in this provider-protocol field; `response`, events, logs, and
          // observation receipts strictly carry fixed catalog/unknown values.
          const responseName =
            result.feedback.tool !== "unknown"
              ? result.feedback.tool
              : typeof call?.name === "string" &&
                  call.name.trim().length > 0 &&
                  call.name.length <= 160
                ? call.name
                : result.feedback.tool;
          this.send({
            toolResponse: {
              functionResponses: [
                { id, name: responseName, response: result.feedback },
              ],
            },
          });
        }
        continue;
      }
      if (cancelledIds?.has(id) || this.toolCalls.has(id)) continue;
      if (this.toolCalls.size >= MAX_TOOL_CALLS)
        throw new Error("Gemini Live tool replay limit");
      const callId = `${connection.generation}:${id}`;
      if (!this.isolatedInstructions) {
        const useTranscriptGuard = Boolean(
          this.options.enableMainDialogueInputTranscription,
        );
        const timingClarification = useTranscriptGuard
          ? this.bookingTimingIntent.checkToolCall(result.data, callId)
          : this.immediateBookingQuestion.checkToolCall(result.data, callId);
        if (timingClarification) {
          if (useTranscriptGuard) {
            blockedTranscriptFallbackBooking = true;
          } else {
            blockedImmediateBooking = true;
            this.resetOutputResampler();
          }
          this.toolCalls.set(id, null);
          this.send({
            toolResponse: {
              functionResponses: [
                { id, name: result.data.name, response: timingClarification },
              ],
            },
          });
          continue;
        }
        if (
          !useTranscriptGuard &&
          result.data.name === "respond_to_confirmation" &&
          (result.data.args.decision === "reject" ||
            result.data.args.decision === "correct")
        ) {
          this.recordMainProposalClearedConfirmation(
            callId,
            this.immediateBookingQuestion.getGeneration(),
          );
        }
      }
      this.toolCalls.set(id, result.data.name);
      this.turnToolCallIds.add(id);
      const responseId = this.startTurn();
      if (this.connection !== connection || this.mutedTurn)
        return {
          blockedImmediateBooking,
          blockedTranscriptFallbackBooking,
        };
      this.emit({
        kind: "tool_proposal",
        responseId,
        itemId: callId,
        callId,
        proposal: result.data,
      });
    }
    return {
      blockedImmediateBooking,
      blockedTranscriptFallbackBooking,
    };
  }

  private receiveAudio(
    connection: Connection,
    parts: unknown[],
    skipImmediateAudioNotice = false,
    skipTranscriptFallbackAudioNotice = false,
  ): void {
    let skippedOutputSum = 0;
    let skippedOutputCount = 0;
    for (const part of parts) {
      if (this.connection !== connection || this.mutedTurn) return;
      const inline = asObject(asObject(part)?.inlineData);
      if (!inline) continue;
      if (
        (inline.mimeType !== "audio/pcm" && inline.mimeType !== OUTPUT_MIME) ||
        typeof inline.data !== "string" ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(inline.data) ||
        inline.data.length % 4 !== 0
      )
        throw new Error("Invalid Gemini Live audio");
      const bytes = Buffer.from(inline.data, "base64");
      if (bytes.length % 2 !== 0) throw new Error("Unaligned Gemini Live PCM");
      const samples: number[] = [];
      for (let offset = 0; offset < bytes.length; offset += 2) {
        const sample = bytes.readInt16LE(offset);
        if (skipImmediateAudioNotice) {
          skippedOutputSum += sample;
          if (++skippedOutputCount === 3) {
            samples.push(Math.round(skippedOutputSum / 3));
            skippedOutputSum = 0;
            skippedOutputCount = 0;
          }
        } else {
          this.outputSum += sample;
          if (++this.outputCount === 3) {
            samples.push(Math.round(this.outputSum / 3));
            this.outputSum = 0;
            this.outputCount = 0;
          }
        }
      }
      if (!samples.length) continue;
      if (!this.emittedAudio) {
        this.noteModelOutput();
      }
      const responseId = this.startTurn();
      if (this.connection !== connection || this.mutedTurn) return;
      this.emittedAudio = true;
      const muLaw = pcm16ToMuLaw(Int16Array.from(samples));
      if (!this.isolatedInstructions) {
        this.bookingTimingIntent.noteModelAudio();
      }
      const routeAttached = Boolean(this.canNudge);
      const shouldObserveImmediateAudio =
        !this.isolatedInstructions &&
        !this.options.enableMainDialogueInputTranscription &&
        !skipImmediateAudioNotice;
      const shouldObserveSpeechFallbackAudio =
        !this.isolatedInstructions &&
        Boolean(this.options.enableMainDialogueInputTranscription) &&
        !skipTranscriptFallbackAudioNotice;
      if (!routeAttached) {
        if (hasEffectiveMuLawAudio(muLaw)) {
          if (shouldObserveImmediateAudio) {
            const questionGeneration =
              this.immediateBookingQuestion.getAwaitingAudioGeneration();
            if (questionGeneration !== null) {
              this.immediateBookingQuestion.noteModelAudio(questionGeneration);
            }
          }
          if (shouldObserveSpeechFallbackAudio) {
            const speechFallbackGeneration =
              this.bookingTimingIntent.getAwaitingSpeechFallbackAudioGeneration();
            if (speechFallbackGeneration !== null) {
              this.bookingTimingIntent.noteModelAudioForSpeechFallback(
                speechFallbackGeneration,
              );
            }
          }
        }
        this.emit({
          kind: "audio_output",
          responseId,
          itemId: responseId,
          outputIndex: 0,
          contentIndex: 0,
          sequence: ++this.sequence,
          audio: muLaw,
        });
        continue;
      }
      const questionGeneration = shouldObserveImmediateAudio
        ? this.immediateBookingQuestion.getAwaitingAudioGeneration()
        : null;
      const speechFallbackGeneration = shouldObserveSpeechFallbackAudio
        ? this.bookingTimingIntent.getAwaitingSpeechFallbackAudioGeneration()
        : null;
      if (questionGeneration !== null || speechFallbackGeneration !== null) {
        let admitted = false;
        const unwatch = watchOutboundAudioTransmission({
          buffer: muLaw.buffer,
          byteOffset: muLaw.byteOffset,
          byteLength: muLaw.byteLength,
          onAdmitted: () => {
            admitted = true;
          },
          onTransmitted: (piece) => {
            if (
              this.terminated ||
              this.connection !== connection ||
              !connection.sessionReady ||
              !hasEffectiveMuLawAudio(piece)
            ) {
              return;
            }
            if (questionGeneration !== null) {
              this.clearRouteFrameObservation();
              this.immediateBookingQuestion.noteModelAudio(questionGeneration);
            }
            if (speechFallbackGeneration !== null) {
              this.bookingTimingIntent.noteModelAudioForSpeechFallback(
                speechFallbackGeneration,
              );
            }
          },
        });
        try {
          this.emit({
            kind: "audio_output",
            responseId,
            itemId: responseId,
            outputIndex: 0,
            contentIndex: 0,
            sequence: ++this.sequence,
            audio: muLaw,
          });
        } finally {
          unwatch();
          if (!admitted && questionGeneration !== null)
            this.resetOutputResampler();
        }
      } else {
        this.emit({
          kind: "audio_output",
          responseId,
          itemId: responseId,
          outputIndex: 0,
          contentIndex: 0,
          sequence: ++this.sequence,
          audio: muLaw,
        });
      }
    }
  }

  private receiveUsage(usage: JsonObject | null): void {
    if (!this.responseId || !usage) return;
    const {
      totalTokenCount: totalTokens,
      promptTokenCount: inputTokens,
      candidatesTokenCount: outputTokens,
    } = usage;
    if (
      !isTokenCount(totalTokens) ||
      !isTokenCount(inputTokens) ||
      !isTokenCount(outputTokens)
    )
      return;
    this.emit({
      kind: "usage",
      responseId: this.responseId,
      totalTokens,
      inputTokens,
      outputTokens,
    });
  }

  private muteCurrentTurn(): void {
    if (this.mutedTurn) return;
    if (!this.isolatedInstructions) this.clearRouteFrameObservation();
    this.holdNudgeInternal();
    this.mutedTurn = true;
    this.resetOutputResampler();
    this.turnToolCallIds.clear();
    for (const id of this.toolCalls.keys()) this.toolCalls.set(id, null);
    if (this.responseId)
      this.emit({ kind: "cancelled", responseId: this.responseId });
  }

  private finishTurn(): void {
    const responseId = this.responseId;
    const muted = this.mutedTurn;
    const emittedAudio = this.emittedAudio;
    const empty = !emittedAudio && !this.receivedToolCall;
    this.finishAudio();
    const openedThisTurn = new Set(this.turnToolCallIds);
    this.resetTurn();
    for (const id of this.toolCalls.keys()) {
      if (muted || !openedThisTurn.has(id)) {
        this.toolCalls.set(id, null);
      }
    }
    if (empty && muted) this.nudgeHeld = true;
    else if (empty) this.scheduleEmptyTurnNudge();
    if (!responseId || muted) return;
    this.emit({ kind: "response_terminal", responseId, status: "completed" });
  }

  private finishAudio(): void {
    const responseId = this.responseId;
    if (!responseId || !this.emittedAudio || this.mutedTurn || this.audioDone)
      return;
    this.audioDone = true;
    this.emit({
      kind: "audio_output_done",
      responseId,
      itemId: responseId,
      outputIndex: 0,
      contentIndex: 0,
    });
  }

  private resetOutputResampler(): void {
    this.outputSum = 0;
    this.outputCount = 0;
  }

  private resetTurn(): void {
    this.responseId = null;
    this.mutedTurn = false;
    this.emittedAudio = false;
    this.audioDone = false;
    this.receivedToolCall = false;
    this.resetOutputResampler();
    this.turnToolCallIds.clear();
  }

  private fail(connection: Connection, message: string): void {
    if (this.connection !== connection) return;
    this.emit({ kind: "error", code: "voice_native_transport_error", message });
    this.disconnect("transport_error");
  }

  private disconnect(reason?: NativeVoiceEndedReason): void {
    this.cancelEmptyTurnNudge();
    this.directCallerInSpeech = false;
    this.clearRouteFrameObservation();
    this.proposalClearedConfirmationCallIds.clear();
    this.isolatedClearedConfirmationCallIds.clear();
    this.clearedFallbackRelay = null;
    this.clearedFallbackRelayToken += 1;
    if (!this.isolatedInstructions) {
      this.immediateBookingQuestion.clearRecord();
      this.bookingTimingIntent.noteCallerSpeechDisconnected();
    }
    this.evaluation?.close(false);
    const connection = this.connection;
    const oldResponse = this.responseId;
    const alreadyCancelled = this.mutedTurn;
    const hadPendingConnect = this.pendingConnect !== null;
    if (this.connectAbort) {
      this.connectAbort.abort();
      this.connectAbort = null;
    }
    this.pendingConnect = null;
    this.connection = null;
    this.resetTurn();
    this.previousInput = undefined;
    this.toolCalls.clear();
    if (connection) {
      clearTimeout(connection.deadline);
      if (!connection.sessionReady)
        connection.rejectReady(
          new Error("Gemini Live disconnected before setup completed"),
        );
      try {
        connection.transport.close(1000);
      } catch {
        // The old transport is already detached.
      }
    }
    if (oldResponse && !alreadyCancelled)
      this.emit({ kind: "cancelled", responseId: oldResponse });
    if (reason && (connection || hadPendingConnect))
      this.emit({ kind: "ended", reason });
  }
}

function decodeMessage(value: unknown): string | null {
  if (typeof value === "string")
    return Buffer.byteLength(value) <= MAX_MESSAGE_BYTES ? value : null;
  if (value instanceof ArrayBuffer && value.byteLength <= MAX_MESSAGE_BYTES)
    return Buffer.from(value).toString("utf8");
  if (value instanceof Uint8Array && value.byteLength <= MAX_MESSAGE_BYTES)
    return Buffer.from(value).toString("utf8");
  return null;
}

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isScheduledPrepareBookingAttempt(
  name: unknown,
  args: unknown,
): boolean {
  if (name !== "prepare_booking") return false;
  const parsedArgs = asObject(args);
  const timing = asObject(parsedArgs?.timing);
  return timing?.mode === "scheduled";
}

function audibleLevel(pcm: Int16Array): number {
  if (!pcm.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const sample = pcm[i]!;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / pcm.length);
}

function hasEffectiveMuLawAudio(muLaw: Uint8Array): boolean {
  return muLawToPcm16(muLaw).some((sample) => sample !== 0);
}

function isConfirmationRejectedOrCorrected(value: unknown): boolean {
  const result = asObject(value);
  if (result?.outcome !== "ok") return false;
  const status = asObject(result.data)?.decision_status;
  return status === "rejected" || status === "corrected";
}
