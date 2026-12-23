import {
  buildProviderToolCatalog,
  parseVoiceProviderToolCall,
  VOICE_BASELINE_SYSTEM_INSTRUCTIONS,
  type DurableApplicationEvent,
  type VoiceToolExecutionResult,
  type VoiceVerificationMethod,
} from "@drts/contracts";

import { muLawToPcm16, pcm16ToMuLaw } from "../../media/audio-codec";
import type {
  NativeAudioDuplexSession,
  NativeConfirmationInput,
  NativeVoiceDuplexEvent,
  NativeVoiceEndedReason,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
} from "./duplex-transport";
import type { NativeVoiceTruncationRecord } from "./types";

const INPUT_MIME = "audio/pcm;rate=16000";
const OUTPUT_MIME = "audio/pcm;rate=24000";
const MAX_TOOL_CALLS = 512;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const EMPTY_TURN_GRACE_MS = 3_000;
const EMPTY_TURN_PROMPT =
  "[EMPTY_TURN] 請依目前進度立即用語音回應來電者。這是系統提醒，不是來電者的答覆，不代表同意、拒絕或更正。不要呼叫 respond_to_confirmation。";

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
  private receivedToolCall = false;
  private canNudge: (() => boolean) | undefined;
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
  private evaluation:
    | {
        close: () => void;
        callId: string;
        submit?: (result: VoiceToolExecutionResult) => void;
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
    if (!frame.length) return;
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
    if (this.connection === connection) this.previousInput = previousInput;
  }

  commitInput(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
    this.previousInput = undefined;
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
  enableEmptyTurnRecovery(canNudge: () => boolean): void {
    this.canNudge = canNudge;
  }

  // The provider can close an empty turn in a mid-sentence pause and then
  // never answer the rest. Caller speech defers the prompt, it does not
  // settle it. Only model output or another prompt does.
  holdEmptyTurnNudge(): void {
    if (!this.nudgeTimer) return;
    this.cancelEmptyTurnNudge();
    this.nudgeHeld = true;
  }

  /** The caller's utterance has ended. Restart the full grace period. */
  resumeEmptyTurnNudge(): void {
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
      try {
        this.sendClientText(EMPTY_TURN_PROMPT, true);
      } catch {
        // send() already failed this connection. Never replay on recovery.
      }
    }, EMPTY_TURN_GRACE_MS);
  }

  requestConfirmationDecision(
    input: NativeConfirmationInput,
    signal: AbortSignal,
  ): void {
    signal.throwIfAborted();
    const parent = this.connection;
    if (
      !parent?.sessionReady ||
      this.isolatedInstructions ||
      !input.audio.length
    )
      throw new Error("Gemini confirmation input unavailable");
    this.evaluation?.close();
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
    let submitted = false;
    const close = () => {
      if (this.evaluation?.close !== close) return;
      this.evaluation = undefined;
      clearTimeout(deadline);
      signal.removeEventListener("abort", close);
      if (!submitted) proposalCancel.abort();
      child.terminate();
    };
    const deadline = setTimeout(close, 10_000);
    signal.addEventListener("abort", close, { once: true });
    this.evaluation = { callId, close };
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
      evaluation.submit = (result) => {
        try {
          if (!isConfirmationCurrent()) return;
          submitted = true;
          child.submitToolResult(event.callId, result);
          // Only the isolated connection knows the function ID. Relay the
          // actual result to the continuing call as context, never as a
          // response to an unrelated function on that socket.
          if (this.connection === parent)
            this.send({
              clientContent: {
                turns: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: `[CONFIRMATION_RESULT] ${JSON.stringify(result)}`,
                      },
                    ],
                  },
                ],
                turnComplete: true,
              },
            });
        } finally {
          close();
        }
      };
      this.emit({
        ...event,
        callId,
        responseId: `${input.requestId}:${event.responseId}`,
        confirmationRequestId: input.requestId,
        isConfirmationCurrent,
        confirmationSignal: AbortSignal.any([signal, proposalCancel.signal]),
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
      .catch(close);
  }

  cancelResponse(responseId = this.responseId): void {
    if (!responseId || responseId !== this.responseId || this.mutedTurn) {
      throw new Error("Gemini Live response is no longer active");
    }
    // Server VAD cancels generation when the caller audio arrives. Fence
    // buffered chunks locally until Gemini reports the turn boundary.
    this.muteCurrentTurn();
  }

  async truncate(): Promise<NativeVoiceTruncationRecord> {
    throw new Error("Gemini Live has no timed output truncation");
  }

  sendToolResponse(callId: string, response: JsonObject): void {
    const prefix = `${this.connection?.generation}:`;
    if (!this.connection?.sessionReady || !callId.startsWith(prefix)) {
      throw new Error("Gemini Live tool call is no longer active");
    }
    const wireId = callId.slice(prefix.length);
    const name = this.toolCalls.get(wireId);
    if (!name) throw new Error("Gemini Live tool call is no longer active");
    this.toolCalls.set(wireId, null);
    this.send({
      toolResponse: { functionResponses: [{ id: wireId, name, response }] },
    });
  }

  submitToolResult(callId: string, result: VoiceToolExecutionResult): void {
    if (callId === this.evaluation?.callId) {
      this.evaluation.submit?.(result);
      return;
    }
    this.sendToolResponse(callId, result as unknown as JsonObject);
  }

  appendApplicationEvent(event: DurableApplicationEvent): void {
    if (!this.connection?.sessionReady) return;
    // Only these fixed prompts request speech. Never echo an event payload,
    // caller text or a proposal identifier into the recovery turn.
    const prompt =
      event.event_type === "confirmation_answer_discarded"
        ? "[CONFIRMATION_ANSWER_DISCARDED] 沒有取得可用的答覆，不代表同意、拒絕或更正。請立即用語音請來電者再明確回答一次。不要呼叫 respond_to_confirmation。"
        : event.event_type === "confirmation_answer_retry_limit"
          ? "[CONFIRMATION_ANSWER_RETRY_LIMIT] 仍未取得可用的答覆，不代表同意、拒絕或更正。請呼叫 present_confirmation 由系統重新覆誦，或開口詢問來電者是否要轉真人。"
          : undefined;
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
                    VOICE_BASELINE_SYSTEM_INSTRUCTIONS.join("\n"),
                },
              ],
            },
            ...(this.isolatedInstructions
              ? {
                  realtimeInputConfig: {
                    automaticActivityDetection: { disabled: true },
                  },
                }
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
        this.emit({
          kind: "session_ready",
          sessionId:
            typeof setup.sessionId === "string"
              ? setup.sessionId
              : `gemini-live-${this.reconnects}`,
        });
        return;
      }

      if (
        this.isolatedInstructions &&
        ((!this.isolatedInputSent &&
          (message.toolCall || message.serverContent)) ||
          message.toolCallCancellation ||
          asObject(message.serverContent)?.interrupted ||
          asObject(message.serverContent)?.turnComplete)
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
      if (content?.interrupted === true) this.muteCurrentTurn();
      const calls = asObject(message.toolCall)?.functionCalls;
      if (Array.isArray(calls))
        this.receiveTools(connection, calls, cancelledIds);
      const parts = asObject(content?.modelTurn)?.parts;
      if (Array.isArray(parts)) this.receiveAudio(connection, parts);
      if (this.connection !== connection) return;
      if (!this.mutedTurn) this.receiveUsage(asObject(message.usageMetadata));
      if (this.connection === connection && content?.turnComplete === true)
        this.finishTurn();
    } catch {
      this.fail(connection, "Invalid Gemini Live message");
    }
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
  ): void {
    if (
      this.isolatedInstructions &&
      (calls.length !== 1 || this.toolCalls.size)
    ) {
      this.disconnect("closed_by_provider");
      return;
    }
    // Even a rejected or replayed call is activity. It may never
    // generate a responseId or a tool_proposal event.
    if (calls.length && !this.mutedTurn) {
      this.receivedToolCall = true;
      this.noteModelOutput();
    }
    for (const raw of calls) {
      if (this.connection !== connection || this.mutedTurn) return;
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
      this.toolCalls.set(id, result.data.name);
      this.turnToolCallIds.add(id);
      const responseId = this.startTurn();
      if (this.connection !== connection || this.mutedTurn) return;
      const callId = `${connection.generation}:${id}`;
      this.emit({
        kind: "tool_proposal",
        responseId,
        itemId: callId,
        callId,
        proposal: result.data,
      });
    }
  }

  private receiveAudio(connection: Connection, parts: unknown[]): void {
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
        this.outputSum += bytes.readInt16LE(offset);
        if (++this.outputCount === 3) {
          samples.push(Math.round(this.outputSum / 3));
          this.outputSum = 0;
          this.outputCount = 0;
        }
      }
      if (!samples.length) continue;
      if (!this.emittedAudio) this.noteModelOutput();
      const responseId = this.startTurn();
      if (this.connection !== connection || this.mutedTurn) return;
      this.emittedAudio = true;
      this.emit({
        kind: "audio_output",
        responseId,
        itemId: responseId,
        outputIndex: 0,
        contentIndex: 0,
        sequence: ++this.sequence,
        audio: pcm16ToMuLaw(Int16Array.from(samples)),
      });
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
    this.holdEmptyTurnNudge();
    this.mutedTurn = true;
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
    if (emittedAudio)
      this.emit({
        kind: "audio_output_done",
        responseId,
        itemId: responseId,
        outputIndex: 0,
        contentIndex: 0,
      });
    this.emit({ kind: "response_terminal", responseId, status: "completed" });
  }

  private resetTurn(): void {
    this.responseId = null;
    this.mutedTurn = false;
    this.emittedAudio = false;
    this.receivedToolCall = false;
    this.outputSum = 0;
    this.outputCount = 0;
    this.turnToolCallIds.clear();
  }

  private fail(connection: Connection, message: string): void {
    if (this.connection !== connection) return;
    this.emit({ kind: "error", code: "voice_native_transport_error", message });
    this.disconnect("transport_error");
  }

  private disconnect(reason?: NativeVoiceEndedReason): void {
    this.cancelEmptyTurnNudge();
    this.evaluation?.close();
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
