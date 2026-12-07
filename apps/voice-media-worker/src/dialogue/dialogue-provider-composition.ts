import { isStrictVoiceMediaEnvironment } from "../server/environment";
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

const LIVE_AUTH_REF_PATTERN = /^AUTH-UV-LIVE-[A-Za-z0-9_-]{3,80}$/;
const DEFAULT_HOSTED_TRANSPORT_TTL_MS = 60 * 60 * 1000;
const MIN_HOSTED_TRANSPORT_TTL_MS = 60 * 1000;
const MAX_HOSTED_TRANSPORT_TTL_MS = 24 * 60 * 60 * 1000;

function isTruthyFlag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function sameHostedTarget(
  a: HostedNativeVoiceTarget,
  b: HostedNativeVoiceTarget,
): boolean {
  if (a.provider !== b.provider || a.modelId !== b.modelId) return false;
  if (a.provider === "openai" && b.provider === "openai") return true;
  if (a.provider === "gemini_vertex" && b.provider === "gemini_vertex") {
    return (
      a.project === b.project &&
      a.location === b.location &&
      a.apiVersion === b.apiVersion
    );
  }
  return false;
}

/**
 * Fail-closed live native voice access composition for `server.ts` (`main()`).
 * Returns `undefined` unless ALL explicit operational & external gates pass:
 *  1. `VOICE_NATIVE_ROUTE_ENABLED=true`
 *  2. `VOICE_NATIVE_LIVE_TRANSPORT_ENABLED=true`
 *  3. `VOICE_NATIVE_ACCOUNT_CAPABILITY_VERIFIED=true`
 *  4. `VOICE_NATIVE_LIVE_AUTH_REF=AUTH-UV-LIVE-...`
 *  5. Credentials for the selected `VOICE_NATIVE_PROVIDER` (`openai_realtime` | `gemini_live`)
 */
export function composeHostedNativeVoiceAccessFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    signal?: AbortSignal;
    nowMs?: number;
    ttlMs?: number;
  } = {},
): HostedNativeVoiceAccess | undefined {
  if (
    !isTruthyFlag(env.VOICE_NATIVE_ROUTE_ENABLED) ||
    !isTruthyFlag(env.VOICE_NATIVE_LIVE_TRANSPORT_ENABLED) ||
    !isTruthyFlag(env.VOICE_NATIVE_ACCOUNT_CAPABILITY_VERIFIED)
  ) {
    return undefined;
  }

  const authRef = env.VOICE_NATIVE_LIVE_AUTH_REF?.trim() ?? "";
  if (!LIVE_AUTH_REF_PATTERN.test(authRef)) {
    return undefined;
  }

  const provider =
    env.VOICE_NATIVE_PROVIDER?.trim().toLowerCase() === "gemini_live"
      ? "gemini_live"
      : "openai_realtime";

  let expectedTarget: HostedNativeVoiceTarget;
  if (provider === "gemini_live") {
    const token = env.VOICE_NATIVE_GEMINI_ACCESS_TOKEN?.trim();
    const project = env.VOICE_NATIVE_GEMINI_PROJECT?.trim();
    const location = env.VOICE_NATIVE_GEMINI_LOCATION?.trim() || "us-central1";
    const modelId =
      env.VOICE_NATIVE_GEMINI_MODEL_ID?.trim() || "gemini-live-2.5-flash";
    if (!token || !project) return undefined;
    expectedTarget = {
      provider: "gemini_vertex",
      modelId,
      project,
      location,
      apiVersion: "v1beta1",
    };
  } else {
    const token =
      env.VOICE_NATIVE_REALTIME_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
    if (!token) return undefined;
    expectedTarget = {
      provider: "openai",
      modelId: DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId,
    };
  }

  try {
    hostedNativeVoiceEndpoint(expectedTarget);
  } catch {
    return undefined;
  }

  const requestedTtl =
    options.ttlMs ?? Number(env.VOICE_NATIVE_TRANSPORT_TTL_MS);
  const ttlMs = Number.isFinite(requestedTtl)
    ? Math.min(
        Math.max(Math.trunc(requestedTtl), MIN_HOSTED_TRANSPORT_TTL_MS),
        MAX_HOSTED_TRANSPORT_TTL_MS,
      )
    : DEFAULT_HOSTED_TRANSPORT_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  const signal = options.signal ?? new AbortController().signal;

  return {
    expiresAt: nowMs + ttlMs,
    signal,
    allowsTarget: (candidate) => sameHostedTarget(candidate, expectedTarget),
  };
}

export interface NativeVoiceDuplexSessionFactoryConfig {
  env?: NodeJS.ProcessEnv;
  transportFactory?: NativeVoiceTransportFactory;
  hostedAccess?: HostedNativeVoiceAccess;
}

/**
 * Builds the native speech-to-speech duplex session factory for either
 * `openai_realtime` or `gemini_live` (`VOICE_NATIVE_PROVIDER`).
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
  const provider =
    env.VOICE_NATIVE_PROVIDER?.trim().toLowerCase() === "gemini_live"
      ? "gemini_live"
      : "openai_realtime";

  if (provider === "gemini_live") {
    const token = env.VOICE_NATIVE_GEMINI_ACCESS_TOKEN?.trim();
    const project = env.VOICE_NATIVE_GEMINI_PROJECT?.trim();
    const location = env.VOICE_NATIVE_GEMINI_LOCATION?.trim() || "us-central1";
    const modelId =
      env.VOICE_NATIVE_GEMINI_MODEL_ID?.trim() || "gemini-live-2.5-flash";
    const voice = env.VOICE_NATIVE_GEMINI_VOICE?.trim() || "Aoede";
    if (!token || !project) return undefined;
    const target: HostedNativeVoiceTarget = {
      provider: "gemini_vertex",
      modelId,
      project,
      location,
      apiVersion: "v1beta1",
    };
    const transportFactory =
      config.transportFactory ??
      (config.hostedAccess
        ? createHostedNativeVoiceTransportFactory(target, config.hostedAccess)
        : undefined);
    if (!transportFactory) return undefined;
    const url = hostedNativeVoiceEndpoint(target);
    return () =>
      new GeminiLiveDuplexSession(transportFactory, {
        url,
        headers: { Authorization: `Bearer ${token}` },
        model: `projects/${project}/locations/${location}/publishers/google/models/${modelId}`,
        voice,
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
