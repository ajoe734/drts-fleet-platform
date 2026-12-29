import {
  GoogleMetadataVertexAiAccessTokenSource,
  type VertexAiAccessTokenSource,
} from "../server/workload-identity-token-source";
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
  type WorkerPlatformRegion,
} from "../providers/native-voice/hosted-native-websocket";
import type {
  NativeAudioDuplexSession,
  NativeVoiceTransportFactory,
} from "../providers/native-voice/duplex-transport";
import {
  isSupportedOpenAiRealtimeGaModelId,
  OPENAI_REALTIME_GA_MODEL_ID,
  type NativeVoiceProfile,
  type NativeVoiceTurnDetection,
  type OpenAiRealtimeGaModelId,
} from "../providers/native-voice/types";
import type { VoiceMediaOutputFence } from "../media/output-fence";
import type { VoiceVerificationMethod } from "@drts/contracts";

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

const DEFAULT_HOSTED_NATIVE_ACCESS_TTL_MS = 3_600_000;

export const DEFAULT_OPENAI_REALTIME_MODEL_ID = OPENAI_REALTIME_GA_MODEL_ID;

export const DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID =
  "gemini-live-2.5-flash-native-audio";

export type NativeVoiceProviderKind = "openai_realtime" | "gemini_live";

export interface OpenAiRealtimeConfig {
  readonly modelId: OpenAiRealtimeGaModelId | undefined;
  readonly apiKeyConfigured: boolean;
  readonly customUrl: string | undefined;
  readonly inputTranscriptionModel: string | undefined;
}

export function resolveOpenAiRealtimeModelId(
  env: NodeJS.ProcessEnv = process.env,
): OpenAiRealtimeGaModelId | undefined {
  const raw = env.VOICE_NATIVE_OPENAI_MODEL_ID?.trim();
  if (!raw) return DEFAULT_OPENAI_REALTIME_MODEL_ID;
  return isSupportedOpenAiRealtimeGaModelId(raw) ? raw : undefined;
}

export function resolveOpenAiRealtimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): OpenAiRealtimeConfig {
  const modelId = resolveOpenAiRealtimeModelId(env);
  const apiKeyConfigured = Boolean(
    env.VOICE_NATIVE_REALTIME_API_KEY?.trim() || env.OPENAI_API_KEY?.trim(),
  );
  const customUrl = env.VOICE_NATIVE_REALTIME_URL?.trim() || undefined;
  const inputTranscriptionModel =
    env.VOICE_NATIVE_INPUT_TRANSCRIPTION_MODEL?.trim() || undefined;
  return {
    modelId,
    apiKeyConfigured,
    customUrl,
    inputTranscriptionModel,
  };
}

export function resolveConfiguredNativeVoiceProvider(
  env: NodeJS.ProcessEnv = process.env,
): NativeVoiceProviderKind | undefined {
  const mode = env.VOICE_NATIVE_PROVIDER?.trim().toLowerCase();
  const openAiCfg = resolveOpenAiRealtimeConfig(env);
  const hasOpenAiKey =
    openAiCfg.apiKeyConfigured && openAiCfg.modelId !== undefined;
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

  const openAiModelId = resolveOpenAiRealtimeModelId(env);
  const openAiConfigured =
    allowOpenAiMode &&
    Boolean(openAiModelId) &&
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
        return openAiConfigured && target.modelId === openAiModelId;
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

const METADATA_REGION_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/region";
const METADATA_REGION_TIMEOUT_MS = 2_000;

/**
 * The region that Cloud Run itself reports for this Worker, never a setting.
 * OpenAI's endpoint names no region, and an approved run gives the region of
 * the Cloud Run resource for it. Undefined outside Cloud Run or if the answer
 * is not Google's. A known region is kept, a failure is asked again.
 * https://docs.cloud.google.com/run/docs/container-contract#metadata-server
 */
export function createCloudRunRegionReader(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): WorkerPlatformRegion {
  let known: string | undefined;
  return async () => {
    if (known) return known;
    try {
      const response = await fetchImpl(METADATA_REGION_URL, {
        headers: { "Metadata-Flavor": "Google" },
        redirect: "error",
        signal: AbortSignal.timeout(METADATA_REGION_TIMEOUT_MS),
      });
      if (!response.ok || response.headers.get("metadata-flavor") !== "Google")
        return undefined;
      known = /^projects\/[0-9]+\/regions\/([a-z]+-[a-z]+[0-9]+)$/.exec(
        (await response.text()).trim(),
      )?.[1];
      return known;
    } catch {
      return undefined;
    }
  };
}

export interface NativeVoiceDuplexSessionFactoryConfig {
  env?: NodeJS.ProcessEnv;
  transportFactory?: NativeVoiceTransportFactory;
  hostedAccess?: HostedNativeVoiceAccess;
  vertexTokenSource?: VertexAiAccessTokenSource;
  /** Read only while a session observer is subscribed. */
  platformRegion?: WorkerPlatformRegion;
  /** Optional explicit OpenAI Realtime GA model selection override. */
  openAiModelId?: OpenAiRealtimeGaModelId;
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
      /** Threaded straight into `OpenAiRealtimeDuplexSession`'s/
       * `GeminiLiveDuplexSession`'s own `availableVerificationMethods`
       * option (see each session's own doc). The caller resolves this
       * per-call -- e.g. from `VoiceApiClient.admitPbxCall`'s own
       * `availableVerificationMethods` field -- before invoking this
       * factory. VOICE-AUTH-CHANNEL-PARITY-20261220 (C10-1): this is the
       * one production composition entry point every real call site uses
       * (`native-voice-route.ts`'s `attachNativeVoiceCallBridge`, and the
       * recording-consent/readback confirmation slots that call the
       * resulting factory with only 2 args) -- so a caller that omits
       * this, or whose own admission projection could not resolve it
       * (old API response, unconfigured SMS, a landline leg with no
       * reachable channel), is normalized to `[]` below, never silently
       * promoted to today's static `IMPLEMENTED_VERIFICATION_METHODS`
       * default. Pass the resolved live array through explicitly to
       * advertise it. */
      availableVerificationMethods?: readonly VoiceVerificationMethod[],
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
    return (
      _sessionId: string,
      _fence: VoiceMediaOutputFence,
      availableVerificationMethods?: readonly VoiceVerificationMethod[],
    ) =>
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
        availableVerificationMethods: availableVerificationMethods ?? [],
      });
  }

  const token =
    env.VOICE_NATIVE_REALTIME_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
  if (!token) return undefined;
  const modelId =
    config.openAiModelId !== undefined
      ? isSupportedOpenAiRealtimeGaModelId(config.openAiModelId)
        ? config.openAiModelId
        : undefined
      : resolveOpenAiRealtimeModelId(env);
  if (!modelId) return undefined;
  const target: HostedNativeVoiceTarget = {
    provider: "openai",
    modelId,
  };
  const transportFactory =
    config.transportFactory ??
    (config.hostedAccess
      ? createHostedNativeVoiceTransportFactory(
          target,
          config.hostedAccess,
          undefined,
          config.platformRegion ?? createCloudRunRegionReader(),
        )
      : undefined);
  if (!transportFactory) return undefined;
  const url =
    env.VOICE_NATIVE_REALTIME_URL?.trim() || hostedNativeVoiceEndpoint(target);
  const inputTranscriptionModel =
    env.VOICE_NATIVE_INPUT_TRANSCRIPTION_MODEL?.trim();
  const profile: NativeVoiceProfile = {
    ...NATIVE_VOICE_DUPLEX_PROFILE,
    modelId,
  };
  return (
    _sessionId: string,
    fence: VoiceMediaOutputFence,
    availableVerificationMethods?: readonly VoiceVerificationMethod[],
  ) => {
    const session = new OpenAiRealtimeDuplexSession(
      transportFactory,
      url,
      token,
      profile,
      {
        fence,
        availableVerificationMethods: availableVerificationMethods ?? [],
      },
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
      availableVerificationMethods?: readonly VoiceVerificationMethod[],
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
