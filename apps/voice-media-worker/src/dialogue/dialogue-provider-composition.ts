import { isStrictVoiceMediaEnvironment } from "../server/environment";
import {
  GoogleMetadataVertexAiAccessTokenSource,
  type VertexAiAccessTokenSource,
} from "../server/workload-identity-token-source";
import { VoiceMediaProviderError } from "../media-provider";
import { OpenAiRealtimeFixtureAdapter } from "../providers/native-voice/native-voice-adapter";
import type { VoiceDialogueProvider } from "./voice-dialogue-provider";
import {
  OpenAiRealtimeDuplexSession,
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
} from "../providers/native-voice/openai-realtime-duplex-session";
import { GeminiLiveDuplexSession } from "../providers/native-voice/gemini-live-duplex-session";
import {
  createHostedNativeVoiceTransportFactory,
  hostedNativeVoiceEndpoint,
  type HostedNativeVoiceAccess,
  type HostedNativeVoiceTarget,
} from "../providers/native-voice/hosted-native-websocket";
import type {
  NativeAudioDuplexSession,
  NativeVoiceTransportFactory,
} from "../providers/native-voice/duplex-transport";
import type {
  NativeVoiceProfile,
  NativeVoiceTurnDetection,
} from "../providers/native-voice/types";
import type { VoiceMediaOutputFence } from "../media/output-fence";

/**
 * AUDIT-VOICE-APPLICATION-WIRING-20261003 R4 residual ("no explicit
 * non-strict fixture opt-in"): `server.ts` previously constructed
 * `OpenAiRealtimeFixtureAdapter` unconditionally, every time, regardless of
 * environment -- the same unconditional-fixture-fallback posture
 * `../server/provider-composition.ts` already refuses for the ASR/TTS
 * media providers (see that module's own doc). This mirrors that exact
 * convention for the dialogue *provider* instead: a strict (staging/
 * production) environment always fails closed here, before any provider
 * instance is ever constructed, and a non-strict environment requires an
 * explicit opt-in (`VOICE_DIALOGUE_PROVIDER_NAME=fixture`) rather than
 * silently defaulting to fixture mode just because nothing else exists.
 *
 * No live `VoiceDialogueProvider` implementation exists at all yet (see
 * `../providers/native-voice/native-voice-adapter.ts`'s own doc) -- unlike
 * `composeVoiceMediaProviders`, there is no real-provider branch to add
 * here later; this seam exists so that fact is an explicit, testable
 * configuration decision instead of an implicit default.
 */
export interface VoiceDialogueComposition {
  createProvider: () => VoiceDialogueProvider;
  /** Always `true` today -- see module doc; kept as a real field (not a
   * hardcoded assumption at every call site) for the same reason
   * `VoiceMediaComposition.productionCapable` is. */
  productionCapable: false;
  notCapableReason: string;
}

const DIALOGUE_NOT_CAPABLE_REASON =
  "No live VoiceDialogueProvider implementation exists yet; only the fixture-mode provider can ever be composed, and only with an explicit VOICE_DIALOGUE_PROVIDER_NAME=fixture opt-in outside a strict environment.";

export interface VoiceDialogueCompositionConfig {
  env?: NodeJS.ProcessEnv;
}

export function composeVoiceDialogueProvider(
  config: VoiceDialogueCompositionConfig = {},
): VoiceDialogueComposition {
  const env = config.env ?? process.env;
  const strict = isStrictVoiceMediaEnvironment(env);
  const requestedProviderName = env.VOICE_DIALOGUE_PROVIDER_NAME?.trim();

  return {
    createProvider: () => {
      if (strict) {
        // Same fail-closed policy `composeVoiceMediaProviders` already
        // enforces for ASR/TTS: a strict environment never falls back to
        // an unverified fixture, whatever `VOICE_DIALOGUE_PROVIDER_NAME`
        // says.
        throw new VoiceMediaProviderError(
          "VOICE_DIALOGUE_PROVIDER_NOT_CONFIGURED",
          DIALOGUE_NOT_CAPABLE_REASON,
          { requestedProviderName, strict },
        );
      }
      if (requestedProviderName !== "fixture") {
        // Explicit opt-in required (R4 residual): absent or any other
        // value refuses to silently default to fixture mode just because
        // it is the only thing that exists.
        throw new VoiceMediaProviderError(
          "VOICE_DIALOGUE_PROVIDER_NOT_CONFIGURED",
          "No VoiceDialogueProvider is configured for this non-strict environment; set VOICE_DIALOGUE_PROVIDER_NAME=fixture to explicitly opt into fixture-mode dialogue.",
          { requestedProviderName, strict },
        );
      }
      return new OpenAiRealtimeFixtureAdapter();
    },
    productionCapable: false,
    notCapableReason: DIALOGUE_NOT_CAPABLE_REASON,
  };
}

// ---------------------------------------------------------------------------
// Native (speech-to-speech) duplex session composition -- the real
// `attachNativeVoiceCallBridge` entry point's own `createDuplexSession`
// factory (UV-NATIVE-002).
// ---------------------------------------------------------------------------

/** `OpenAiRealtimeDuplexSession`'s own `turn_detection` type
 * (`../providers/native-voice/types.ts`) does not declare these two GA
 * Realtime server_vad fields -- extended locally here (never by editing
 * that shared type) purely to type the extra properties this composition
 * sends over the wire via `profile.turnDetection`. */
interface OpenAiServerVadTurnDetection extends NativeVoiceTurnDetection {
  /** Keeps the provider's own normal end-of-turn response creation on
   * (`OPENAI_REALTIME_REFERENCE_REF`'s documented default) -- explicit so
   * this composition's own `interrupt_response: false` below is never
   * mistaken for also suppressing this. */
  create_response?: boolean;
  /** Explicitly OFF, overriding the provider's own documented default of
   * `true`: this worker's own `NativeVoiceCallRoute` already runs its own
   * local-VAD barge-in deterministically
   * (`fence.localClear()`/`duplexSession.truncate()`/`cancelResponse()`,
   * strictly PBX-flush-before-provider-cancel --
   * `../server/native-voice-route.ts`'s own `handleBargeIn`). Leaving the
   * provider's own default on would let ITS server independently
   * auto-truncate/cancel the instant its own VAD detects speech, racing
   * this worker's fence ordering with a second, uncoordinated
   * cancellation path -- the exact class of ordering bug this task's own
   * barge-in fence exists to prevent, just moved server-side instead of
   * fixed. */
  interrupt_response?: boolean;
}

const NATIVE_VOICE_TURN_DETECTION: OpenAiServerVadTurnDetection = {
  ...DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.turnDetection,
  create_response: true,
  interrupt_response: false,
};

/** Same profile `OpenAiRealtimeDuplexSession` otherwise defaults to,
 * except for the explicit `turn_detection` auto-interruption control above
 * -- still `accountCapabilityVerified: false` (UV-EXEC-027/028), so
 * `OpenAiRealtimeDuplexSession.connect()` still refuses to ever actually
 * dial out with this profile until that gate opens. */
const NATIVE_VOICE_DUPLEX_PROFILE: NativeVoiceProfile = {
  ...DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
  turnDetection: NATIVE_VOICE_TURN_DETECTION,
};

const NATIVE_VOICE_REALTIME_URL = `wss://api.openai.com/v1/realtime?model=${DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId}`;
const DEFAULT_HOSTED_NATIVE_ACCESS_TTL_MS = 3_600_000;

export const DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID =
  "gemini-live-2.5-flash-native-audio";

export type NativeVoiceProviderKind = "openai_realtime" | "gemini_live";

export function resolveConfiguredNativeVoiceProvider(
  env: NodeJS.ProcessEnv = process.env,
): NativeVoiceProviderKind | undefined {
  const mode = env.VOICE_NATIVE_PROVIDER?.trim().toLowerCase();
  const hasOpenAiKey = Boolean(
    env.VOICE_NATIVE_REALTIME_API_KEY?.trim() || env.OPENAI_API_KEY?.trim(),
  );
  const geminiCfg = resolveGeminiLiveVertexConfig(env);
  const hasGeminiVertex = Boolean(
    geminiCfg.project && (geminiCfg.staticToken || geminiCfg.useMetadataToken),
  );

  if (mode === "gemini_live") {
    return hasGeminiVertex ? "gemini_live" : undefined;
  }
  if (mode === "openai_realtime") {
    return hasOpenAiKey ? "openai_realtime" : undefined;
  }
  if (hasOpenAiKey) return "openai_realtime";
  if (hasGeminiVertex) return "gemini_live";
  return undefined;
}

/**
 * Only providers that support programmatic text-driven audio synthesis turns
 * (`appendApplicationEvent` + `requestResponse`) can drive isolated native
 * duplex confirmation readback. Gemini Live triggers responses through voice
 * activity detection rather than `requestResponse()`, so Gemini deployments
 * rely on deterministic TTS (Google Cloud TTS or OpenAI TTS) for confirmation
 * readback.
 */
export function nativeVoiceProviderSupportsDuplexReadback(
  provider: NativeVoiceProviderKind | undefined,
): boolean {
  return provider === "openai_realtime";
}

export interface GeminiLiveVertexConfig {
  readonly project: string | undefined;
  readonly location: string;
  readonly modelId: string;
  readonly voice: string;
  readonly staticToken: string | undefined;
  readonly useMetadataToken: boolean;
}

/**
 * Resolves Vertex AI Gemini Live configuration from environment variables.
 * Uses `gemini-live-2.5-flash-native-audio` by default (`us-central1`).
 */
export function resolveGeminiLiveVertexConfig(
  env: NodeJS.ProcessEnv = process.env,
): GeminiLiveVertexConfig {
  const project = env.VOICE_NATIVE_GEMINI_PROJECT?.trim() || undefined;
  const location = env.VOICE_NATIVE_GEMINI_LOCATION?.trim() || "us-central1";
  const modelId =
    env.VOICE_NATIVE_GEMINI_MODEL_ID?.trim() ||
    DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID;
  const voice = env.VOICE_NATIVE_GEMINI_VOICE?.trim() || "Aoede";
  const staticToken = env.VOICE_NATIVE_GEMINI_ACCESS_TOKEN?.trim() || undefined;
  const useMetadataToken =
    env.VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN?.trim().toLowerCase() === "true";
  return {
    project,
    location,
    modelId,
    voice,
    staticToken,
    useMetadataToken,
  };
}

/**
 * Opt-in runtime hosted WebSocket access for real Realtime Voice LLM testing
 * (D2/D3). Remains `undefined` unless BOTH `VOICE_NATIVE_ROUTE_ENABLED=true`
 * and `VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED=true` are configured.
 * Supports OpenAI Realtime, Vertex AI Gemini Live, or both simultaneously
 * (`VOICE_NATIVE_PROVIDER=auto|both` or unset).
 */
export function createRuntimeHostedNativeVoiceAccess(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  ttlMs: number = DEFAULT_HOSTED_NATIVE_ACCESS_TTL_MS,
): HostedNativeVoiceAccess | undefined {
  if (
    env.VOICE_NATIVE_ROUTE_ENABLED?.trim().toLowerCase() !== "true" ||
    env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED?.trim().toLowerCase() !== "true"
  ) {
    return undefined;
  }

  const mode = env.VOICE_NATIVE_PROVIDER?.trim().toLowerCase();
  const allowOpenAiMode = mode !== "gemini_live";
  const allowGeminiMode = mode !== "openai_realtime";

  const openAiConfigured =
    allowOpenAiMode &&
    Boolean(
      env.VOICE_NATIVE_REALTIME_API_KEY?.trim() || env.OPENAI_API_KEY?.trim(),
    );
  const geminiCfg = resolveGeminiLiveVertexConfig(env);
  const geminiConfigured =
    allowGeminiMode &&
    Boolean(
      geminiCfg.project &&
      (geminiCfg.staticToken || geminiCfg.useMetadataToken),
    );

  if (!openAiConfigured && !geminiConfigured) {
    return undefined;
  }

  return {
    get expiresAt() {
      return Date.now() + ttlMs;
    },
    signal,
    allowsTarget: (target: HostedNativeVoiceTarget) => {
      if (target.provider === "openai") {
        return (
          openAiConfigured &&
          target.modelId === DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId
        );
      }
      return (
        geminiConfigured &&
        target.provider === "gemini_vertex" &&
        target.project === geminiCfg.project &&
        target.location === geminiCfg.location &&
        target.modelId === geminiCfg.modelId
      );
    },
  };
}

export interface NativeVoiceDuplexSessionFactoryConfig {
  env?: NodeJS.ProcessEnv;
  transportFactory?: NativeVoiceTransportFactory;
  hostedAccess?: HostedNativeVoiceAccess;
  vertexTokenSource?: VertexAiAccessTokenSource;
}

/**
 * Builds a duplex session factory for the requested native voice provider
 * (`openai_realtime` or `gemini_live`), enabling both to be composed
 * side-by-side for A/B comparison without global overrides.
 */
export function composeNativeVoiceDuplexSessionFactoryForProvider(
  provider: NativeVoiceProviderKind,
  config: NativeVoiceDuplexSessionFactoryConfig = {},
):
  | ((
      sessionId: string,
      fence: VoiceMediaOutputFence,
    ) => NativeAudioDuplexSession)
  | undefined {
  const env = config.env ?? process.env;

  if (provider === "gemini_live") {
    const cfg = resolveGeminiLiveVertexConfig(env);
    const hasTokenProvider = Boolean(
      cfg.staticToken || config.vertexTokenSource || cfg.useMetadataToken,
    );
    if (!cfg.project || !hasTokenProvider) return undefined;
    const project = cfg.project;
    const target: HostedNativeVoiceTarget = {
      provider: "gemini_vertex",
      modelId: cfg.modelId,
      project,
      location: cfg.location,
      apiVersion: "v1beta1",
    };
    const transportFactory =
      config.transportFactory ??
      (config.hostedAccess
        ? createHostedNativeVoiceTransportFactory(target, config.hostedAccess)
        : undefined);
    if (!transportFactory) return undefined;
    const url = hostedNativeVoiceEndpoint(target);
    const tokenSource = cfg.staticToken
      ? undefined
      : (config.vertexTokenSource ??
        new GoogleMetadataVertexAiAccessTokenSource());
    return () =>
      new GeminiLiveDuplexSession(transportFactory, {
        url,
        headers: cfg.staticToken
          ? { Authorization: `Bearer ${cfg.staticToken}` }
          : {},
        ...(tokenSource
          ? { getAccessToken: (sig) => tokenSource.getAccessToken(sig) }
          : {}),
        model: `projects/${project}/locations/${cfg.location}/publishers/google/models/${cfg.modelId}`,
        voice: cfg.voice,
      });
  }

  const token =
    env.VOICE_NATIVE_REALTIME_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
  if (!token) return undefined;
  const target: HostedNativeVoiceTarget = {
    provider: "openai",
    modelId: DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId,
  };
  const transportFactory =
    config.transportFactory ??
    (config.hostedAccess
      ? createHostedNativeVoiceTransportFactory(target, config.hostedAccess)
      : undefined);
  if (!transportFactory) return undefined;
  const url =
    env.VOICE_NATIVE_REALTIME_URL?.trim() || NATIVE_VOICE_REALTIME_URL;
  const inputTranscriptionModel =
    env.VOICE_NATIVE_INPUT_TRANSCRIPTION_MODEL?.trim();
  return (_sessionId: string, fence: VoiceMediaOutputFence) => {
    const session = new OpenAiRealtimeDuplexSession(
      transportFactory,
      url,
      token,
      NATIVE_VOICE_DUPLEX_PROFILE,
      { fence },
    );
    if (inputTranscriptionModel)
      session.configureInputTranscription(inputTranscriptionModel);
    return session;
  };
}

/**
 * Builds the native speech-to-speech duplex session factory for
 * `openai_realtime`, `gemini_live`, or `auto`/`both` (`VOICE_NATIVE_PROVIDER`).
 * Uses an injected `transportFactory` in tests or builds the real hosted Undici
 * WebSocket transport via `createHostedNativeVoiceTransportFactory` when
 * `hostedAccess` and provider credentials are supplied. Fails closed (`undefined`)
 * when required credentials or transport access are absent.
 */
export function composeNativeVoiceDuplexSessionFactory(
  config: NativeVoiceDuplexSessionFactoryConfig = {},
):
  | ((
      sessionId: string,
      fence: VoiceMediaOutputFence,
    ) => NativeAudioDuplexSession)
  | undefined {
  const env = config.env ?? process.env;
  const mode = env.VOICE_NATIVE_PROVIDER?.trim().toLowerCase();

  if (mode === "gemini_live") {
    return composeNativeVoiceDuplexSessionFactoryForProvider(
      "gemini_live",
      config,
    );
  }
  if (mode === "openai_realtime") {
    return composeNativeVoiceDuplexSessionFactoryForProvider(
      "openai_realtime",
      config,
    );
  }
  return (
    composeNativeVoiceDuplexSessionFactoryForProvider(
      "openai_realtime",
      config,
    ) ??
    composeNativeVoiceDuplexSessionFactoryForProvider("gemini_live", config)
  );
}
