import {
  parseVoiceProviderToolCall,
  type DurableApplicationEvent,
  type VoiceToolExecutionResult,
  type VoiceVerificationMethod,
} from "@drts/contracts";
import { VoiceMediaProviderError } from "../../media-provider";
import {
  BookingTimingIntentTracker,
  type BookingTimingSpeechMetadata,
} from "./booking-timing-intent";
import {
  buildMainDialogueSystemInstructions,
  type VoiceClock,
} from "./current-time-context";
import {
  isSupportedOpenAiRealtimeGaModelId,
  OPENAI_REALTIME_DOCS_REF,
  OPENAI_REALTIME_GA_MODEL_ID,
  toOpenAiRealtimeGaAudioFormat,
  type NativeVoiceProfile,
  type OpenAiRealtimeGaClientEvent,
  type OpenAiRealtimeGaInputTranscription,
  type OpenAiRealtimeGaModelId,
  type OpenAiRealtimeGaServerEvent,
  type OpenAiRealtimeGaSessionConfig,
} from "./types";
import { transcribeAnswer } from "./openai-answer-transcript";
import {
  getRealtimeVoiceTools,
  RealtimeSharedGateBridge,
} from "./shared-gate-bridge";
import { spokenEventPrompt } from "./spoken-event-prompts";
import type {
  NativeConfirmationInput,
  NativeVoiceToolProposalEvent,
  NativeVoiceDuplexEvent,
  NativeVoiceEndedReason,
  NativeVoiceInputUtteranceRef,
  NativeVoiceTransportFactory,
  NativeVoiceTransportLike,
  VoiceAgentDuplexSession,
} from "./duplex-transport";
import type { VoiceMediaOutputFence } from "../../media/output-fence";
import type { VoiceConfirmationController } from "../../dialogue/confirmation/confirmation-controller";

/**
 * OpenAI Realtime wire-protocol implementation of the provider-neutral
 * `NativeAudioDuplexSession` contract (UV-NATIVE-001, SD §14), over the
 * current (GA) Realtime protocol (`OpenAiRealtimeGaClientEvent`/
 * `OpenAiRealtimeGaServerEvent`, `./types.ts`) -- see that module's doc
 * comment for exactly which event names/fields changed from the retired
 * beta protocol (per `OPENAI_REALTIME_DEPRECATIONS_REF`, confirmed in this
 * task's review at `.local/uv-native-001-verify/review-ccca10ed/review.md`
 * R1, 2026-11-30) still used by `native-voice-adapter.ts`'s unrelated
 * UV-EXEC-026 fixture adapter. Tool-catalog mapping and barge-in fencing are
 * reused unchanged from `./shared-gate-bridge.ts` (UV-EXEC-026) rather than
 * duplicated here; those event shapes (function call, response.done, error,
 * transcription, cancel, truncate) did not change between protocols.
 *
 * VCS-OPENAI-001 (VOICE-LLM-REDESIGN-20261207, depends on VCS-CONTRACT-001):
 * implements the frozen `VoiceAgentDuplexSession` port (`./duplex-transport.ts`)
 * on top of the above -- `submitToolResult` now delivers a given `call_id`'s
 * result at most once and rejects one proposed under an earlier
 * `connectGeneration` (a reconnect's fresh server-side session never saw
 * that call, so forwarding its result would desynchronize the wire);
 * `appendApplicationEvent` now queues rather than throws when no transport
 * is currently established, since a durable application event/receipt is a
 * session-level fact, not scoped to any one connection attempt, and must
 * survive a transport gap instead of being dropped. `getLatestUtteranceRefs`
 * surfaces the causal speech-boundary tracking already decoupled from
 * `supportsInputTranscript` below.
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
  /** Owned by the telephony/PBX leg (VCS-PBX-001 scope); this session has no
   * independent knowledge of call-leg identity and only threads this value
   * through unchanged into `getLatestUtteranceRefs()`. */
  callerLegId?: string;
  /** Snapshot accessor for the shared output-fence's current playback
   * sequence, read at each caller speech boundary for
   * `NativeVoiceInputUtteranceRef.startedAfterPlaybackSeq`. Defaults to a
   * constant `0` because no caller of this session wires a real sequence
   * source yet; a verified wiring is for whichever task first correlates
   * this session with a live `VoiceMediaOutputFence` sequence counter. */
  getPlaybackSequence?: () => number;
  /** Currently-deliverable identity-verification methods (apps/api's
   * `availableVoiceIdentityMethods`, surfaced over the wire today via
   * `VoiceApiClient.admitPbxCall`'s `availableVerificationMethods` field)
   * this session should advertise via `begin_identity_verification`'s
   * `method` enum -- narrowed or, if empty, the tool removed entirely; see
   * `buildProviderToolCatalog`'s own doc (`@drts/contracts`). Omitted
   * (every composition caller today -- no native-voice provider account is
   * verified yet, UV-EXEC-027/028) keeps the static enum, unchanged. */
  availableVerificationMethods?: readonly VoiceVerificationMethod[];
  /** Optional clock invoked on each `connect()` / `reconnect()` and
   * `requestResponse()` to inject current `Asia/Taipei` time context. Never
   * used for isolated confirmation decisions. Defaults to `() => new Date()`. */
  now?: VoiceClock;
}

export const DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE: NativeVoiceProfile = {
  candidateId: "openai_realtime",
  provider: "openai",
  modelId: OPENAI_REALTIME_GA_MODEL_ID,
  protocolVersion: "ga",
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

export function createOpenAiRealtimeDuplexProfile(
  modelId: OpenAiRealtimeGaModelId = OPENAI_REALTIME_GA_MODEL_ID,
  overrides?: Partial<
    Omit<
      NativeVoiceProfile,
      "candidateId" | "provider" | "modelId" | "protocolVersion"
    >
  >,
): NativeVoiceProfile {
  if (!isSupportedOpenAiRealtimeGaModelId(modelId)) {
    throw new NativeVoiceSessionError(
      "NATIVE_VOICE_UNSUPPORTED_MODEL",
      `Unsupported OpenAI Realtime GA model '${String(modelId)}'.`,
    );
  }
  return {
    ...DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
    ...overrides,
    modelId,
  };
}

/** Bounds `seenEventIds` so a long-lived call cannot grow it forever; a
 * replayed event this far back is no longer distinguishable from a fresh
 * one with a coincidentally reused id, which is an acceptable trade-off for
 * a bounded-memory guard against protocol replay, not a security boundary. */
const MAX_TRACKED_EVENT_IDS = 1000;

/** Used for the caller's answer to a confirmation unless the session names
 * another model. Audio committed as one turn, without VAD. */
const ANSWER_TRANSCRIPTION: OpenAiRealtimeGaInputTranscription = {
  model: "gpt-transcribe",
  languages: ["zh"],
};

/** Same bounded-memory trade-off as `MAX_TRACKED_EVENT_IDS`, applied to the
 * record of proposed-but-not-yet-settled tool calls `submitToolResult`
 * checks against. */
const MAX_TRACKED_TOOL_CALLS = 500;

/** Bounds `utteranceRefs` so `getLatestUtteranceRefs()` reflects only recent
 * causal history for a long-lived call, not its entire lifetime. */
const MAX_TRACKED_UTTERANCE_REFS = 50;

function confirmationEventId(requestId: string | undefined): string {
  return `confirm_${requestId}`;
}

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** Projects a server-acknowledged `session.updated` session object onto
 * only the fields an outgoing `session.update` request may carry, dropping
 * server-assigned response metadata (`id`/`object`/`expires_at`,
 * `OpenAiRealtimeGaSessionResponseMetadata`) so one connection's
 * acknowledgement can never leak into a later connection's own
 * `reconnect()`/`connect()` request (R9, review-41dc21c0/review.md). An
 * explicit allowlist, not a type cast or rest-spread, so any other
 * unanticipated response-only field the server adds is dropped too instead
 * of silently riding along in the real (untyped-at-runtime) JSON. */
function toClientWritableSessionConfig(
  session: OpenAiRealtimeGaSessionConfig,
): OpenAiRealtimeGaSessionConfig {
  const writable: OpenAiRealtimeGaSessionConfig = { type: "realtime" };
  if (session.output_modalities !== undefined)
    writable.output_modalities = session.output_modalities;
  if (session.instructions !== undefined)
    writable.instructions = session.instructions;
  if (session.tools !== undefined) writable.tools = session.tools;
  if (session.tool_choice !== undefined)
    writable.tool_choice = session.tool_choice;
  if (session.temperature !== undefined)
    writable.temperature = session.temperature;
  if (session.max_output_tokens !== undefined)
    writable.max_output_tokens = session.max_output_tokens;
  if (session.audio !== undefined) writable.audio = session.audio;
  return writable;
}

export class OpenAiRealtimeDuplexSession implements VoiceAgentDuplexSession {
  readonly candidateId = "openai_realtime" as const;

  private readonly bridge: RealtimeSharedGateBridge;
  private readonly listeners = new Set<
    (event: NativeVoiceDuplexEvent) => void
  >();
  private readonly seenEventIds: string[] = [];
  private readonly seenEventIdSet = new Set<string>();
  private readonly callerLegId: string;
  private readonly getPlaybackSequence: () => number;
  private readonly availableVerificationMethods:
    | readonly VoiceVerificationMethod[]
    | undefined;
  private readonly now: VoiceClock;
  /** Queued application events a transport gap (not yet connected, or
   * between reconnects) prevented from being sent immediately -- flushed as
   * soon as a new transport opens, instead of being dropped (VCS-OPENAI-001
   * acceptance: "晚到收據保留"). */
  private applicationEventsPaused = false;
  private readonly pendingApplicationEvents: DurableApplicationEvent[] = [];
  /** Proposed calls and already answered argument errors, keyed to
   * the `connectGeneration` active when it was proposed. `submitToolResult`
   * uses this to deliver each call id's result at most once and to reject
   * one proposed under an earlier (now-superseded) connection generation
   * (VCS-OPENAI-001 acceptance: "結果僅回一次、舊 generation 拒絕"). */
  private readonly pendingToolCalls = new Map<
    string,
    { generation: number; submitted: boolean }
  >();
  private confirmation:
    | {
        requestId: string;
        generation: number;
        responseId?: string;
        proposal?: NativeVoiceToolProposalEvent;
        arguments?: string;
        ambiguous: boolean;
        signal: AbortSignal;
        transcript: Promise<string | undefined>;
        onUnresolved: (() => void) | undefined;
        createEvent: OpenAiRealtimeGaClientEvent;
        pendingCreate?: OpenAiRealtimeGaClientEvent | undefined;
        retriedActiveResponse?: boolean;
      }
    | undefined;
  /** The last decision handed out. Kept in memory for this one answer only. */
  private decided:
    | { callId: string; transcript: Promise<string | undefined> }
    | undefined;
  private transcription: AbortController | undefined;
  private readonly utteranceRefs: NativeVoiceInputUtteranceRef[] = [];
  /** `input_item_id` -> playback-sequence snapshot taken at
   * `input_audio_buffer.speech_started`, consumed at the matching
   * `speech_stopped` to finalize a `NativeVoiceInputUtteranceRef`. */
  private readonly pendingUtteranceStarts = new Map<string, number>();
  private readonly bookingTimingIntent = new BookingTimingIntentTracker();
  private timingUtteranceSeq = 0;
  private timingSpeechStartSeq = 0;
  private timingSpeechStopSeq = 0;
  private readonly timingUtterancesByItem = new Map<
    string,
    {
      seq: number;
      audioStartMs?: number;
      audioEndMs?: number;
      startOrder?: number;
      stopOrder?: number;
    }
  >();
  private inputSequenceCounter = 0;

  /** The established (open, promoted) transport -- `undefined` until a
   * `NativeVoiceTransportFactory`-created transport has actually fired
   * "open" and been adopted. Every message/response-lifecycle handler below
   * fences on `this.transport === <the transport that delivered the event>`
   * so a superseded, closed or never-promoted transport cannot drive
   * session state (review-ccca10ed/review.md R3/R4/R5c). */
  private transport: NativeVoiceTransportLike | undefined;
  /** The in-flight `connect()`/`reconnect()` attempt that has not yet fired
   * "open" (or been abandoned), together with a `settle` callback that
   * resolves/rejects that attempt's `openTransport()` promise directly --
   * independently of whichever transport event (if any) eventually arrives.
   * Tracked separately from `transport` so `terminate()`/`reconnect()` can
   * close and *settle* it even though it was never promoted, instead of
   * leaking it (R3a/R3d) or leaving its promise pending forever when no
   * later transport event ever fires (R3e/R3f). Once `settle` has run once
   * (cancelled, errored, closed, or opened) the attempt is terminal: a late
   * "open" on the same transport must never promote it (R6). */
  private pendingAttempt:
    | { transport: NativeVoiceTransportLike; settle: (error?: Error) => void }
    | undefined;
  /** The in-flight open attempt's promise, shared by concurrent `connect()`
   * callers instead of each starting its own transport (R3c). */
  private pendingOpen: Promise<void> | undefined;
  private connectGeneration = 0;
  private clientEventSeq = 0;
  private audioSequence = 0;
  private sessionConfig: OpenAiRealtimeGaSessionConfig;
  private sessionId: string | undefined;
  private sessionReady = false;
  private activeResponseId: string | null = null;
  private interruptedResponseId: string | null = null;
  // A valid proposal delegates response.create to the route's batch drain.
  // An invalid-only turn has no such drain. Allow one correction until the
  // next caller utterance or a successful proposal, never during confirmation.
  private argumentRecovery: "idle" | "pending" | "suppressed" = "idle";
  private correctionAttempted = false;
  /** Every response id this session has adopted as active via an actually
   * received `response.created` -- never via inference from some other
   * response-scoped event (see `checkActiveResponse`, R5b). Used to fence a
   * replayed/duplicated `response.created` for an id that has already
   * concluded from reactivating it over the real current response (R5a). */
  private readonly knownResponseIds = new Set<string>();
  private terminated = false;

  constructor(
    private readonly transportFactory: NativeVoiceTransportFactory,
    private readonly url: string,
    private readonly authorizationToken: string,
    readonly profile: NativeVoiceProfile = DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
    options: OpenAiRealtimeDuplexSessionOptions = {},
  ) {
    this.bridge = new RealtimeSharedGateBridge(
      options.fence,
      options.confirmationController,
    );
    this.callerLegId = options.callerLegId ?? "";
    this.getPlaybackSequence = options.getPlaybackSequence ?? (() => 0);
    this.availableVerificationMethods = options.availableVerificationMethods;
    this.now = options.now ?? (() => new Date());
    this.sessionConfig = {
      type: "realtime",
      output_modalities: ["audio"],
      tools: getRealtimeVoiceTools(
        this.availableVerificationMethods
          ? {
              availableVerificationMethods: this.availableVerificationMethods,
            }
          : undefined,
      ),
      audio: {
        input: {
          format: toOpenAiRealtimeGaAudioFormat(profile.inputAudioFormat),
          turn_detection: profile.turnDetection,
        },
        output: {
          format: toOpenAiRealtimeGaAudioFormat(profile.outputAudioFormat),
          voice: profile.voice,
        },
      },
    };
  }

  get supportsInputTranscript(): boolean {
    return this.sessionConfig.audio?.input?.transcription != null;
  }

  get inputSilenceDurationMs(): number | undefined {
    const silenceMs =
      this.sessionConfig.audio?.input?.turn_detection?.silence_duration_ms;
    return typeof silenceMs === "number" &&
      Number.isFinite(silenceMs) &&
      silenceMs > 0
      ? silenceMs
      : undefined;
  }

  /** Opt-in: enables the optional `audio.input.transcription` capability
   * (SD §14) before `connect()`. Mirrors the current GA Realtime
   * `session.audio.input.transcription` field (./types.ts). */
  configureInputTranscription(model: string | null): void {
    if (this.transport || this.pendingAttempt) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_SESSION_ALREADY_CONNECTED",
        "Input transcription must be configured before connect().",
      );
    }
    const input = this.sessionConfig.audio?.input ?? {
      format: toOpenAiRealtimeGaAudioFormat(this.profile.inputAudioFormat),
      turn_detection: this.profile.turnDetection,
    };
    this.sessionConfig = {
      ...this.sessionConfig,
      audio: {
        ...this.sessionConfig.audio,
        input: {
          ...input,
          transcription: model === null ? null : { model },
        },
      },
    };
  }

  private assertCanConnect(): void {
    if (this.profile.accountCapabilityVerified) {
      throw new VoiceMediaProviderError(
        "voice_fixture_forbidden",
        "OpenAI Realtime duplex session has no verified production account; " +
          "real credentials and SIP trunks are gated at UV-EXEC-027 and UV-EXEC-028.",
        {
          candidateId: this.profile.candidateId,
          modelId: this.profile.modelId,
          docs: OPENAI_REALTIME_DOCS_REF,
        },
      );
    }
    if (
      this.profile.protocolVersion !== "ga" ||
      !isSupportedOpenAiRealtimeGaModelId(this.profile.modelId)
    ) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_UNSUPPORTED_MODEL",
        `Unsupported OpenAI Realtime GA model '${String(this.profile.modelId)}' (protocol '${String(this.profile.protocolVersion)}').`,
      );
    }
    if (!this.authorizationToken || !this.authorizationToken.trim()) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_AUTHORIZATION_REQUIRED",
        "An authorization token is required to establish a Realtime session.",
      );
    }
    // GA Realtime `audio/pcm` is wire-fixed at 24000 Hz and the G.711
    // formats (`audio/pcmu`/`audio/pcma`, ./types.ts
    // `toOpenAiRealtimeGaAudioFormat`) are wire-fixed at 8000 Hz; this
    // profile carries a single `sampleRateHz` for both directions, so each
    // direction's actual format is checked against that one declared rate
    // rather than assuming either format. A format declaring any other rate
    // would silently mismatch its own audio timing/companding on the wire
    // rather than being resampled, so it is rejected up front instead of
    // constructing a transport (review-270f948b R7 for pcm16;
    // review-db1a34fc R8 for G.711 and for mixed input/output formats whose
    // required rates conflict -- a conflicting pair can never both satisfy
    // the single shared `sampleRateHz`, so this also rejects every mixed
    // combination without a separate check).
    this.assertAudioDirectionRateSupported(
      "input",
      this.profile.inputAudioFormat,
    );
    this.assertAudioDirectionRateSupported(
      "output",
      this.profile.outputAudioFormat,
    );
  }

  private assertAudioDirectionRateSupported(
    direction: "input" | "output",
    format: NativeVoiceProfile["inputAudioFormat"],
  ): void {
    if (format === "pcm16" && this.profile.sampleRateHz !== 24000) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_UNSUPPORTED_PCM_RATE",
        `GA Realtime PCM ${direction} is fixed at 24000 Hz; profile declares pcm16 at ${this.profile.sampleRateHz} Hz.`,
      );
    }
    if (
      (format === "g711_ulaw" || format === "g711_alaw") &&
      this.profile.sampleRateHz !== 8000
    ) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_UNSUPPORTED_G711_RATE",
        `GA Realtime G.711 ${direction} is fixed at 8000 Hz; profile declares ${format} at ${this.profile.sampleRateHz} Hz.`,
      );
    }
  }

  async connect(): Promise<void> {
    this.assertNotTerminated();
    this.assertCanConnect();
    if (this.transport) return;
    if (this.pendingOpen) return this.pendingOpen;
    const generation = ++this.connectGeneration;
    const attempt = this.openTransport(generation);
    this.pendingOpen = attempt;
    this.clearPendingOpenWhenSettled(attempt);
    return attempt;
  }

  async reconnect(): Promise<void> {
    this.assertNotTerminated();
    this.assertCanConnect();
    // Bump the generation *before* touching any existing transport: both the
    // abandoned pending transport's "close" and the established previous
    // transport's "close" listeners close over the old generation --
    // bumping first makes each see itself as already-superseded (so neither
    // leaks, double-closes, nor emits a spurious "ended"/rejection for what
    // is actually a clean reconnect; R3d).
    const generation = ++this.connectGeneration;
    this.cancelPendingTransport();
    const previous = this.transport;
    this.transport = undefined;
    this.sessionReady = false;
    this.activeResponseId = null;
    this.interruptedResponseId = null;
    this.confirmation = undefined;
    this.transcription?.abort();
    this.argumentRecovery = "idle";
    this.correctionAttempted = false;
    this.utteranceRefs.length = 0;
    this.pendingUtteranceStarts.clear();
    this.timingUtterancesByItem.clear();
    this.timingSpeechStartSeq = 0;
    this.timingSpeechStopSeq = 0;
    // Event IDs (including session.created) belong to one socket. Response
    // and submitted call replay fences remain session-wide.
    this.seenEventIds.length = 0;
    this.seenEventIdSet.clear();
    if (previous) {
      try {
        previous.close(1000, "reconnecting");
      } catch {
        // Best effort only; the abandoned transport's own events are fenced
        // by transport identity regardless of whether close() succeeds.
      }
    }
    const attempt = this.openTransport(generation);
    this.pendingOpen = attempt;
    this.clearPendingOpenWhenSettled(attempt);
    await attempt;
    if (generation !== this.connectGeneration || this.terminated) return;
    this.emit({ kind: "reconnected", attempt: generation });
  }

  /** Clears `pendingOpen` once `attempt` settles, without leaving an
   * unconsumed (and therefore "unhandled rejection"-flagged) derived promise
   * behind -- `attempt` itself is still independently observed by its real
   * consumer (the `connect()`/`reconnect()` caller), so swallowing the
   * rejection here only affects this bookkeeping continuation. */
  private clearPendingOpenWhenSettled(attempt: Promise<void>): void {
    attempt.then(
      () => {
        if (this.pendingOpen === attempt) this.pendingOpen = undefined;
      },
      () => {
        if (this.pendingOpen === attempt) this.pendingOpen = undefined;
      },
    );
  }

  /** Settles (rejects) and forgets an in-flight (not-yet-open) connection
   * attempt, if any, so `terminate()`/`reconnect()` never leak it
   * (R3a/R3d) -- and, critically, never leave its `connect()`/`reconnect()`
   * caller's promise pending forever waiting for a transport event that may
   * never come (R3e/R3f). Settlement happens here directly, independently
   * of whatever the transport itself does when closed. */
  private cancelPendingTransport(): void {
    const pending = this.pendingAttempt;
    if (!pending) return;
    pending.settle(
      new NativeVoiceSessionError(
        "NATIVE_VOICE_TRANSPORT_SUPERSEDED",
        "Connection attempt was cancelled before it finished opening.",
      ),
    );
    try {
      pending.transport.close(1000, "superseded");
    } catch {
      // Best effort; the attempt's promise has already settled above.
    }
  }

  private openTransport(generation: number): Promise<void> {
    const transport = this.transportFactory(this.url, this.buildHeaders());
    const isCurrent = () =>
      generation === this.connectGeneration && !this.terminated;
    let settled = false;

    return new Promise<void>((resolve, reject) => {
      /** Resolves/rejects this attempt exactly once. Idempotent so that
       * cancellation, an error, a close, and a (possibly later, possibly
       * synchronous) transport event can never double-settle or race each
       * other -- and so that once settled, a late "open" on this same
       * transport can be recognized as terminal and refused promotion
       * (R6), instead of relying on the generation/termination check alone. */
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (this.pendingAttempt?.transport === transport)
          this.pendingAttempt = undefined;
        if (error) reject(error);
        else resolve();
      };
      this.pendingAttempt = { transport, settle };

      transport.addEventListener("open", () => {
        if (settled) {
          // This attempt already concluded (cancelled/errored/closed)
          // before this "open" arrived; it must never be promoted to the
          // established transport, even though the socket itself is open
          // (R6) -- discard it instead.
          try {
            transport.close(1000, "superseded");
          } catch {
            // Already closing/closed; nothing left to do.
          }
          return;
        }
        if (!isCurrent()) {
          // Superseded (reconnect/terminate) before it ever opened, but
          // not yet settled by cancelPendingTransport(); do not adopt it --
          // just close the now-redundant socket.
          try {
            transport.close(1000, "superseded");
          } catch {
            // Already closing/closed; nothing left to do.
          }
          settle();
          return;
        }
        this.transport = transport;
        try {
          const instructions = buildMainDialogueSystemInstructions(this.now);
          this.sessionConfig = { ...this.sessionConfig, instructions };
          this.sendClientEvent({
            type: "session.update",
            session: this.sessionConfig,
          });
          this.flushPendingApplicationEvents();
          settle();
        } catch {
          settle(new Error("Realtime setup failed"));
        }
      });

      transport.addEventListener("error", (event) => {
        const wasEstablished = this.transport === transport;
        const message =
          typeof event.data === "string"
            ? event.data
            : "Native voice transport error.";
        if (wasEstablished) {
          this.failEstablishedTransport(transport, message);
          return;
        }
        settle(
          new NativeVoiceSessionError("NATIVE_VOICE_TRANSPORT_ERROR", message),
        );
      });

      transport.addEventListener("close", () => {
        if (this.transport === transport) {
          this.transport = undefined;
          this.sessionReady = false;
          // A closed connection's active response cannot survive into
          // whatever connect() builds next -- the replacement transport has
          // its own fresh server session with no response of its own yet
          // (R10, review-ccca10ed/round6-987f79ad.md). `knownResponseIds`
          // (the replay fence) is intentionally left intact. A fresh
          // connection also gets a fresh `item_id` namespace from the
          // provider, so an unfinished speech-boundary pairing from this
          // transport can never be finalized against the next one's items.
          this.activeResponseId = null;
          this.interruptedResponseId = null;
          this.transcription?.abort();
          this.pendingUtteranceStarts.clear();
          this.timingUtterancesByItem.clear();
          this.timingSpeechStartSeq = 0;
          this.timingSpeechStopSeq = 0;
          this.emit({ kind: "ended", reason: "closed_by_provider" });
          return;
        }
        // Closed before (or instead of) ever opening. If this attempt is
        // still unsettled, that means nobody else (terminate()/reconnect())
        // has already cancelled/settled it -- the connect()/reconnect()
        // promise must settle promptly rather than hang (R3b). If it was
        // already settled (by cancellation, a prior error, or a promotion
        // elsewhere), this is a no-op.
        settle(
          new NativeVoiceSessionError(
            "NATIVE_VOICE_TRANSPORT_CLOSED",
            "Transport closed before the connection finished opening.",
          ),
        );
      });

      transport.addEventListener("message", (event) => {
        if (this.terminated) return;
        // Only the currently established transport may drive session
        // state; a pending, superseded, or already-closed transport's late
        // message must never reach a consumer (R4/R5c/R6).
        if (this.transport !== transport) return;
        this.handleRawMessage(event.data);
      });
    });
  }

  /** An established transport failing after it was already open: emit an
   * observable failure and fence it off, instead of silently swallowing the
   * error and leaving `isConnected()` true (R4). */
  private failEstablishedTransport(
    transport: NativeVoiceTransportLike,
    message: string,
  ): void {
    if (this.transport !== transport) return;
    this.transport = undefined;
    this.sessionReady = false;
    // Same connection-local invalidation as the "close" path above (R10):
    // an established-transport error must not let its response survive
    // into the next connect()'s fresh session either.
    this.activeResponseId = null;
    this.interruptedResponseId = null;
    this.transcription?.abort();
    this.pendingUtteranceStarts.clear();
    this.timingUtterancesByItem.clear();
    this.timingSpeechStartSeq = 0;
    this.timingSpeechStopSeq = 0;
    try {
      transport.close(1000, "transport_error");
    } catch {
      // Already failing; nothing left to do with this transport.
    }
    this.emit({ kind: "error", code: "voice_native_transport_error", message });
    this.emit({ kind: "ended", reason: "transport_error" });
  }

  private buildHeaders(): Record<string, string> {
    // GA Realtime sessions need only bearer auth; the retired
    // `OpenAI-Beta: realtime=v1` header is never sent (review-ccca10ed R1).
    return {
      Authorization: `Bearer ${this.authorizationToken}`,
    };
  }

  sendAudioFrame(frame: Uint8Array): void {
    this.assertNotTerminated();
    this.sendClientEvent({
      type: "input_audio_buffer.append",
      audio: bytesToBase64(frame),
    });
  }

  commitInput(): void {
    this.assertNotTerminated();
    this.sendClientEvent({ type: "input_audio_buffer.commit" });
  }

  clearInput(): void {
    this.assertNotTerminated();
    this.sendClientEvent({ type: "input_audio_buffer.clear" });
  }

  requestResponse(promptRef?: string): void {
    this.assertNotTerminated();
    this.sendClientEvent({
      type: "response.create",
      response: {
        ...(promptRef ? { metadata: { prompt_ref: promptRef } } : {}),
        output_modalities: ["audio"],
        instructions: buildMainDialogueSystemInstructions(this.now),
        tools: getRealtimeVoiceTools(
          this.availableVerificationMethods
            ? {
                availableVerificationMethods: this.availableVerificationMethods,
              }
            : undefined,
        ),
      },
    });
  }

  beginConfirmationInput(signal: AbortSignal): void {
    signal.throwIfAborted();
    const generation = this.connectGeneration;
    const input = this.sessionConfig.audio?.input;
    const detection = input?.turn_detection;
    if (!input || !detection || detection.create_response === false) return;
    // Keep server speech events, but reserve the conversation's single
    // response slot for the explicit input while local VAD is collecting it.
    const configure = (create_response: boolean) =>
      this.sendClientEvent({
        type: "session.update",
        session: {
          type: "realtime",
          audio: {
            input: {
              format: input.format,
              turn_detection: { ...detection, create_response },
            },
          },
        },
      });
    configure(false);
    signal.addEventListener(
      "abort",
      () => {
        if (this.connectGeneration !== generation || !this.isConnected())
          return;
        try {
          configure(true);
        } catch {
          // A transport that closed while retiring this input cannot be reused.
        }
      },
      { once: true },
    );
  }

  requestConfirmationDecision(
    input: NativeConfirmationInput,
    signal: AbortSignal,
    onUnresolved?: () => void,
  ): void {
    signal.throwIfAborted();
    const main = this.transport;
    if (
      !this.isConnected() ||
      this.sessionConfig.audio?.input?.format.type !== "audio/pcmu" ||
      !input.audio.length
    ) {
      throw new Error("Confirmation requires a connected G.711 caller input");
    }
    this.transcription?.abort();
    const transcription = (this.transcription = new AbortController());
    const createEvent: OpenAiRealtimeGaClientEvent = {
      type: "response.create",
      event_id: confirmationEventId(input.requestId),
      response: {
        // Only this audio is input. Write the function call to the normal
        // conversation so submitToolResult can deliver its matching output.
        conversation: "auto",
        input: [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_audio", audio: bytesToBase64(input.audio) },
            ],
          },
        ],
        metadata: { confirmation_request_id: input.requestId },
        instructions: input.instructions,
        output_modalities: ["text"],
        tools: getRealtimeVoiceTools().filter(
          (tool) => tool.name === "respond_to_confirmation",
        ),
        tool_choice: "required",
      },
    };
    const request: NonNullable<OpenAiRealtimeDuplexSession["confirmation"]> = {
      generation: this.connectGeneration,
      requestId: input.requestId,
      signal,
      ambiguous: false,
      onUnresolved,
      createEvent,
      // The model below hears the same audio, but its arguments cannot vouch
      // for what was said in it.
      transcript: transcribeAnswer(
        () => {
          const transport = this.transportFactory(
            this.url,
            this.buildHeaders(),
          );
          if (transport === main)
            throw new Error("Expected a separate transcription connection");
          return transport;
        },
        input.audio,
        this.sessionConfig.audio.input.transcription ?? ANSWER_TRANSCRIPTION,
        AbortSignal.any([signal, transcription.signal]),
      ),
    };
    this.confirmation = request;
    signal.addEventListener("abort", () => this.unresolved(request), {
      once: true,
    });
    if (
      this.activeResponseId !== null &&
      this.interruptedResponseId !== this.activeResponseId
    ) {
      request.pendingCreate = createEvent;
      this.interruptedResponseId = this.activeResponseId;
      this.sendClientEvent({ type: "response.cancel" });
      return;
    }
    this.sendClientEvent(createEvent);
  }

  /** Drops a judgment that can no longer produce a decision. */
  private unresolved(request: OpenAiRealtimeDuplexSession["confirmation"]) {
    if (!request || this.confirmation !== request) return;
    this.confirmation = undefined;
    request.onUnresolved?.();
  }

  async confirmationTranscript(callId: string): Promise<string | undefined> {
    return this.decided?.callId === callId
      ? this.decided.transcript
      : undefined;
  }

  relayConfirmationResult(result: VoiceToolExecutionResult): void {
    this.assertNotTerminated();
    this.sendUserText(`[CONFIRMATION_RESULT] ${JSON.stringify(result)}`);
  }

  /** Delivers `result` for `callId` at most once, and only while `callId`
   * was proposed (via `tool_proposal`) under the connection generation that
   * is still current -- a call id this session never proposed, or one
   * proposed before a `reconnect()` since superseded it, is rejected
   * without sending anything, because the server-side session that call id
   * belonged to no longer exists (R10-style reasoning: a reconnect's fresh
   * session has no way to accept a `function_call_output` for a call it
   * never issued). Both rejection paths and the already-submitted path emit
   * `stale_response_ignored` -- the frozen `NativeVoiceDiagnosticEvent` code
   * union (`./duplex-transport.ts`) has no dedicated code for tool-result
   * outcomes, and "an event this session chose not to act on" (that type's
   * own doc comment) describes all three exactly. */
  submitToolResult(callId: string, result: VoiceToolExecutionResult): void {
    this.assertNotTerminated();
    const record = this.pendingToolCalls.get(callId);
    if (!record || record.generation !== this.connectGeneration) {
      this.emit({
        kind: "diagnostic",
        code: "stale_response_ignored",
        detail: {
          reason: record ? "stale_connection_generation" : "unknown_call_id",
          callId,
          proposedGeneration: record?.generation,
          currentGeneration: this.connectGeneration,
        },
      });
      return;
    }
    if (record.submitted) {
      this.emit({
        kind: "diagnostic",
        code: "stale_response_ignored",
        detail: { reason: "duplicate_tool_result", callId },
      });
      return;
    }
    record.submitted = true;
    this.sendFunctionOutput(callId, result);
  }

  private sendFunctionOutput(callId: string, result: object): void {
    this.sendClientEvent({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(result),
      },
    });
  }

  setApplicationEventsPaused(paused: boolean): void {
    this.applicationEventsPaused = paused;
    if (paused) this.pendingApplicationEvents.length = 0;
  }

  /** Unlike `submitToolResult`, never generation-fenced: a durable
   * application event (an operation receipt, etc.) is a session-level fact
   * that must still reach the conversation after a reconnect, not a
   * call-scoped wire exchange the new server-side session never saw. When
   * no transport is currently established this queues `event` instead of
   * throwing, so a receipt that becomes ready during a transport gap is
   * retained and flushed on the next transport rather than lost
   * (VCS-OPENAI-001 acceptance: "晚到收據保留"). */
  appendApplicationEvent(event: DurableApplicationEvent): void {
    this.assertNotTerminated();
    if (this.applicationEventsPaused) return;
    const prompt = spokenEventPrompt(event.event_type);
    if (!this.transport) {
      // A prompt to speak now is no durable fact. Never replay it later.
      if (!prompt) this.pendingApplicationEvents.push(event);
      return;
    }
    if (prompt) this.sendUserText(prompt);
    else this.sendApplicationEventNow(event);
  }

  private sendApplicationEventNow(event: DurableApplicationEvent): void {
    this.sendUserText(
      `[APPLICATION_EVENT:${event.event_type}] ${JSON.stringify(event.public_projection)}`,
    );
  }

  private sendUserText(text: string): void {
    this.sendClientEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
  }

  private flushPendingApplicationEvents(): void {
    while (this.pendingApplicationEvents.length > 0) {
      const event = this.pendingApplicationEvents.shift();
      if (event) this.sendApplicationEventNow(event);
    }
  }

  getConnectionGeneration(): number {
    return this.connectGeneration;
  }

  getLatestUtteranceRefs(): readonly NativeVoiceInputUtteranceRef[] {
    return this.utteranceRefs;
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
    this.argumentRecovery = "suppressed";
    this.interruptedResponseId = target;
    this.sendClientEvent({ type: "response.cancel", response_id: target });
  }

  async truncate(itemId: string, audioEndMs: number) {
    this.assertNotTerminated();
    const transport = this.transport;
    const record = await this.bridge.handleBargeIn(itemId, audioEndMs);
    if (this.transport !== transport) return record;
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
    this.bookingTimingIntent.reset();
    this.timingUtteranceSeq = 0;
    this.timingSpeechStartSeq = 0;
    this.timingSpeechStopSeq = 0;
    this.timingUtterancesByItem.clear();
    this.transcription?.abort();
    const transport = this.transport;
    this.transport = undefined;
    this.sessionReady = false;
    this.activeResponseId = null;
    this.interruptedResponseId = null;
    this.cancelPendingTransport();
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

  private sendClientEvent(event: OpenAiRealtimeGaClientEvent): void {
    if (!this.transport) {
      throw new NativeVoiceSessionError(
        "NATIVE_VOICE_SESSION_NOT_CONNECTED",
        "Cannot send a Realtime client event before connect() has completed.",
      );
    }
    const withId: OpenAiRealtimeGaClientEvent = event.event_id
      ? event
      : { ...event, event_id: `cevt_${++this.clientEventSeq}` };
    const transport = this.transport;
    try {
      transport.send(JSON.stringify(withId));
    } catch (error) {
      this.failEstablishedTransport(transport, "Realtime send failed");
      throw error;
    }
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

  // Recovery sends run inside the transport's message callback. Contain a
  // failed send here, and only retire the connection that actually failed.
  private sendArgumentRecovery(send: () => void): void {
    const transport = this.transport;
    if (!transport) return;
    try {
      send();
    } catch {
      this.failEstablishedTransport(transport, "Realtime tool recovery failed");
    }
  }

  private trackPendingToolCall(callId: string, submitted = false): void {
    this.pendingToolCalls.set(callId, {
      generation: this.connectGeneration,
      submitted,
    });
    if (this.pendingToolCalls.size > MAX_TRACKED_TOOL_CALLS) {
      const oldest = this.pendingToolCalls.keys().next().value;
      if (oldest !== undefined) this.pendingToolCalls.delete(oldest);
    }
  }

  private recordUtteranceRef(itemId: string): void {
    const startedAfterPlaybackSeq =
      this.pendingUtteranceStarts.get(itemId) ?? 0;
    this.pendingUtteranceStarts.delete(itemId);
    const ref: NativeVoiceInputUtteranceRef = {
      utteranceRef: `utt_${this.connectGeneration}_${itemId}`,
      inputItemId: itemId,
      callerLegId: this.callerLegId,
      inputSequence: ++this.inputSequenceCounter,
      startedAfterPlaybackSeq,
      // This provider's GA server-side VAD (`turn_detection`) is opaque to
      // this session -- it has no independent echo-classification signal
      // of its own and must never assert a filtering guarantee it cannot
      // verify (the same "unknown_pending_live" posture `types.ts`'s
      // `NativeVoiceUnknownsRecord` takes elsewhere in this module, rather
      // than fabricating confidence).
      echoFiltered: false,
      capturedAt: new Date().toISOString(),
    };
    this.utteranceRefs.push(ref);
    if (this.utteranceRefs.length > MAX_TRACKED_UTTERANCE_REFS) {
      this.utteranceRefs.shift();
    }
  }

  private ensureTimingUtterance(itemId: string): {
    seq: number;
    audioStartMs?: number;
    audioEndMs?: number;
    startOrder?: number;
    stopOrder?: number;
  } {
    let entry = this.timingUtterancesByItem.get(itemId);
    if (!entry) {
      entry = { seq: ++this.timingUtteranceSeq };
      this.timingUtterancesByItem.set(itemId, entry);
    }
    return entry;
  }

  private toSpeechTiming(entry: {
    audioStartMs?: number;
    audioEndMs?: number;
    startOrder?: number;
    stopOrder?: number;
  }): BookingTimingSpeechMetadata {
    return {
      ...(entry.audioStartMs !== undefined
        ? { audioStartMs: entry.audioStartMs }
        : {}),
      ...(entry.audioEndMs !== undefined
        ? { audioEndMs: entry.audioEndMs }
        : {}),
      ...(entry.startOrder !== undefined
        ? { startOrder: entry.startOrder }
        : {}),
      ...(entry.stopOrder !== undefined ? { stopOrder: entry.stopOrder } : {}),
    };
  }

  private syncTimingUtterance(entry: {
    seq: number;
    audioStartMs?: number;
    audioEndMs?: number;
    startOrder?: number;
    stopOrder?: number;
  }): void {
    this.bookingTimingIntent.updateUtteranceTiming(
      entry.seq,
      this.toSpeechTiming(entry),
      this.connectGeneration,
    );
  }

  private handleRawMessage(data: unknown): void {
    if (typeof data !== "string") return;
    let event: OpenAiRealtimeGaServerEvent;
    try {
      event = JSON.parse(data) as OpenAiRealtimeGaServerEvent;
    } catch {
      this.emit({
        kind: "error",
        code: "voice_native_malformed_event",
        message: "Received malformed JSON from the Realtime transport.",
      });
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
   * `stale_response_ignored` diagnostic has already been emitted. Unlike
   * the pre-review version, this never adopts an unknown response id as
   * active on first sighting -- a response-scoped event with no preceding
   * `response.created` is always stale (R5b). */
  private checkActiveResponse(
    event: OpenAiRealtimeGaServerEvent & { response_id: string },
  ): boolean {
    if (event.response_id === this.activeResponseId) return true;
    this.emit({
      kind: "diagnostic",
      code: "stale_response_ignored",
      detail: {
        responseId: event.response_id,
        activeResponseId: this.activeResponseId,
        type: event.type,
      },
    });
    return false;
  }

  private handleServerEvent(event: OpenAiRealtimeGaServerEvent): void {
    switch (event.type) {
      case "session.created": {
        this.sessionId = event.session.id;
        this.sessionReady = true;
        this.emit({ kind: "session_ready", sessionId: event.session.id });
        return;
      }
      case "session.updated": {
        const update = toClientWritableSessionConfig(event.session);
        // A temporary VAD hold belongs only to this transport. It must
        // neither mask the next hold nor survive reconnect.
        const detection = update.audio?.input?.turn_detection;
        if (
          detection?.create_response === false &&
          this.profile.turnDetection.create_response !== false
        ) {
          detection.create_response = true;
        }
        this.sessionConfig = { ...this.sessionConfig, ...update };
        return;
      }
      case "response.created": {
        const responseId = event.response.id;
        if (this.knownResponseIds.has(responseId)) {
          // A duplicated/replayed start for a response id that has already
          // concluded (or is already active) -- never reactivate it over
          // the real current response (R5a).
          this.emit({
            kind: "diagnostic",
            code: "stale_response_ignored",
            detail: {
              responseId,
              activeResponseId: this.activeResponseId,
              type: event.type,
            },
          });
          return;
        }
        const pending = this.confirmation;
        if (
          pending &&
          pending.generation === this.connectGeneration &&
          pending.requestId === event.response.metadata?.confirmation_request_id
        ) {
          if (pending.responseId !== undefined) pending.ambiguous = true;
          else pending.responseId = responseId;
        }
        this.argumentRecovery = "idle";
        this.activeResponseId = responseId;
        this.interruptedResponseId = null;
        this.knownResponseIds.add(responseId);
        const promptRef = event.response.metadata?.prompt_ref;
        this.emit({
          kind: "response_started",
          responseId,
          ...(promptRef ? { promptRef } : {}),
        });
        return;
      }
      case "response.output_audio.delta": {
        if (!this.checkActiveResponse(event)) return;
        const audio =
          typeof event.delta === "string"
            ? base64ToBytes(event.delta)
            : new Uint8Array(0);
        if (
          audio.byteLength > 0 &&
          this.confirmation?.responseId !== event.response_id &&
          this.interruptedResponseId !== event.response_id
        ) {
          this.bookingTimingIntent.noteModelAudio();
        }
        this.emit({
          kind: "audio_output",
          responseId: event.response_id,
          itemId: event.item_id,
          outputIndex: event.output_index,
          contentIndex: event.content_index,
          sequence: ++this.audioSequence,
          audio,
        });
        return;
      }
      case "response.output_audio.done": {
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
        const pending = this.confirmation;
        const isolated = pending && pending.responseId === event.response_id;
        const id = event.call_id;
        const validId =
          typeof id === "string" &&
          id.length > 0 &&
          id.trim() === id &&
          id.length <= 155;
        const existingCall = this.pendingToolCalls.get(id);
        if (
          existingCall &&
          (isolated || existingCall.generation === this.connectGeneration)
        ) {
          if (isolated) pending.ambiguous = true;
          return;
        }
        let args: unknown;
        try {
          if (typeof event.arguments === "string")
            args = JSON.parse(event.arguments);
        } catch {
          // Malformed JSON stays outside the tool contract. Never echo the wire.
        }
        const parsed = parseVoiceProviderToolCall(event.name, args);
        if (!validId || !parsed.success) {
          if (isolated) pending.ambiguous = true;
          this.emit({
            kind: "error",
            code: "voice_tool_proposal_invalid",
            message: "Invalid Realtime tool call",
          });
          const feedback = !parsed.success && parsed.feedback;
          if (
            feedback &&
            validId &&
            !isolated &&
            this.activeResponseId === event.response_id &&
            this.interruptedResponseId !== event.response_id
          ) {
            this.trackPendingToolCall(id, true);
            if (this.argumentRecovery === "idle")
              this.argumentRecovery = "pending";
            this.sendArgumentRecovery(() =>
              this.sendFunctionOutput(id, feedback),
            );
          }
          return;
        }
        const proposal: NativeVoiceToolProposalEvent = {
          kind: "tool_proposal",
          responseId: event.response_id,
          itemId: event.item_id,
          callId: id,
          proposal: parsed.data,
        };
        if (isolated) {
          // A later cancellation, incomplete output or second decision still
          // invalidates confirmation. Never retry it as an ordinary tool.
          if (pending.proposal || event.name !== "respond_to_confirmation") {
            pending.ambiguous = true;
            return;
          }
          pending.arguments = event.arguments;
          pending.proposal = proposal;
          return;
        }
        if (this.interruptedResponseId === event.response_id) {
          if (this.bookingTimingIntent.wouldBlockToolCall(parsed.data)) {
            return;
          }
        } else {
          const timingClarification = this.bookingTimingIntent.checkToolCall(
            parsed.data,
            id,
          );
          if (timingClarification) {
            this.trackPendingToolCall(id, true);
            if (this.argumentRecovery === "idle")
              this.argumentRecovery = "pending";
            this.sendArgumentRecovery(() =>
              this.sendFunctionOutput(id, timingClarification),
            );
            return;
          }
        }
        this.argumentRecovery = "suppressed";
        this.correctionAttempted = false;
        this.trackPendingToolCall(id);
        this.emit(proposal);
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        if (!this.supportsInputTranscript) return;
        const timing =
          typeof event.item_id === "string" && event.item_id.length > 0
            ? this.ensureTimingUtterance(event.item_id)
            : undefined;
        this.bookingTimingIntent.recordUtterance(
          event.transcript,
          timing?.seq,
          event.content_index,
          timing !== undefined
            ? {
                epoch: this.connectGeneration,
                speechTiming: this.toSpeechTiming(timing),
              }
            : {
                epoch: this.connectGeneration,
                positioned: false,
              },
        );
        this.emit({
          kind: "input_transcript",
          itemId: event.item_id,
          transcript: event.transcript,
        });
        return;
      }
      case "conversation.item.input_audio_transcription.failed": {
        if (!this.supportsInputTranscript) return;
        const timing =
          typeof event.item_id === "string" && event.item_id.length > 0
            ? this.ensureTimingUtterance(event.item_id)
            : undefined;
        if (timing !== undefined) {
          this.bookingTimingIntent.recordUtterancePartFailure(
            timing.seq,
            event.content_index,
            {
              epoch: this.connectGeneration,
              speechTiming: this.toSpeechTiming(timing),
            },
          );
        }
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
            detail: {
              responseId,
              activeResponseId: this.activeResponseId,
              type: event.type,
            },
          });
          return;
        }
        this.activeResponseId = null;
        this.interruptedResponseId = null;
        const pending = this.confirmation;
        if (pending && pending.responseId === responseId) {
          const proposal = pending.proposal;
          const output = event.response.output;
          const nonReasoningOutput = Array.isArray(output)
            ? output.filter((item) => item?.type !== "reasoning")
            : [];
          if (
            event.response.status === "completed" &&
            proposal &&
            !pending.ambiguous &&
            Array.isArray(output) &&
            nonReasoningOutput.length === 1 &&
            nonReasoningOutput[0]?.type === "function_call" &&
            nonReasoningOutput[0].id === proposal.itemId &&
            nonReasoningOutput[0].call_id === proposal.callId &&
            nonReasoningOutput[0].name === proposal.proposal.name &&
            nonReasoningOutput[0].arguments === pending.arguments &&
            (!event.response.metadata ||
              event.response.metadata.confirmation_request_id ===
                pending.requestId) &&
            pending.generation === this.connectGeneration &&
            !pending.signal.aborted
          ) {
            this.confirmation = undefined;
            this.decided = {
              callId: proposal.callId,
              transcript: pending.transcript,
            };
            this.trackPendingToolCall(proposal.callId);
            this.emit({
              ...proposal,
              confirmationRequestId: pending.requestId,
              isConfirmationCurrent: () =>
                pending.generation === this.connectGeneration &&
                !pending.signal.aborted,
            });
          } else this.unresolved(pending);
        }
        if (event.response.status === "cancelled") {
          this.emit({ kind: "cancelled", responseId });
        } else {
          this.emit({
            kind: "response_terminal",
            responseId,
            status: event.response.status,
          });
        }
        const queuedConfirmation = this.confirmation;
        if (
          queuedConfirmation?.pendingCreate &&
          queuedConfirmation.generation === this.connectGeneration &&
          !queuedConfirmation.signal.aborted &&
          this.isConnected()
        ) {
          const nextCreate = queuedConfirmation.pendingCreate;
          queuedConfirmation.pendingCreate = undefined;
          try {
            this.sendClientEvent(nextCreate);
          } catch {
            this.unresolved(queuedConfirmation);
          }
        }
        if (
          event.response.status === "completed" &&
          this.argumentRecovery === "pending" &&
          !this.correctionAttempted &&
          !this.confirmation &&
          !this.activeResponseId &&
          this.isConnected()
        ) {
          this.correctionAttempted = true;
          this.sendArgumentRecovery(() => this.requestResponse());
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
        const pending = this.confirmation;
        this.emit({
          kind: "error",
          code: event.error.code ?? event.error.type,
          message: event.error.message,
        });
        // The judgment was never started. Do not wait for its deadline, unless
        // it raced with an active main response that can be cancelled once.
        if (
          pending &&
          pending.responseId === undefined &&
          event.error.event_id === confirmationEventId(pending.requestId)
        ) {
          if (
            event.error.code === "conversation_already_has_active_response" &&
            !pending.retriedActiveResponse &&
            this.activeResponseId !== null &&
            !pending.signal.aborted &&
            this.isConnected()
          ) {
            pending.retriedActiveResponse = true;
            pending.pendingCreate = pending.createEvent;
            if (this.interruptedResponseId !== this.activeResponseId) {
              this.interruptedResponseId = this.activeResponseId;
              this.sendClientEvent({ type: "response.cancel" });
            }
          } else {
            this.unresolved(pending);
          }
        }
        return;
      }
      case "input_audio_buffer.speech_started":
        this.argumentRecovery = "suppressed";
        this.correctionAttempted = false;
        if (this.activeResponseId) {
          this.interruptedResponseId = this.activeResponseId;
        }
        // Always track/emit causal speech-boundary events even when input
        // transcripts are disabled so utterance correlation and barge-in
        // never depend on ASR text.
        this.pendingUtteranceStarts.set(
          event.item_id,
          this.getPlaybackSequence(),
        );
        if (typeof event.item_id === "string" && event.item_id.length > 0) {
          const timing = this.ensureTimingUtterance(event.item_id);
          if (timing.startOrder === undefined) {
            timing.startOrder = ++this.timingSpeechStartSeq;
          }
          if (
            timing.audioStartMs === undefined &&
            typeof event.audio_start_ms === "number" &&
            Number.isFinite(event.audio_start_ms) &&
            event.audio_start_ms >= 0
          ) {
            timing.audioStartMs = event.audio_start_ms;
          }
          this.syncTimingUtterance(timing);
        }
        this.emit({ kind: "input_speech_started", itemId: event.item_id });
        return;
      case "input_audio_buffer.speech_stopped":
        if (typeof event.item_id === "string" && event.item_id.length > 0) {
          const timing = this.ensureTimingUtterance(event.item_id);
          if (timing.stopOrder === undefined) {
            timing.stopOrder = ++this.timingSpeechStopSeq;
          }
          if (
            timing.audioEndMs === undefined &&
            typeof event.audio_end_ms === "number" &&
            Number.isFinite(event.audio_end_ms) &&
            event.audio_end_ms >= 0
          ) {
            timing.audioEndMs = event.audio_end_ms;
          }
          this.syncTimingUtterance(timing);
        }
        this.recordUtteranceRef(event.item_id);
        this.emit({ kind: "input_speech_stopped", itemId: event.item_id });
        return;
      default:
        return;
    }
  }
}
