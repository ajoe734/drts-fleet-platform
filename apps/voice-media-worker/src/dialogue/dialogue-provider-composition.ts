import { isStrictVoiceMediaEnvironment } from "../server/environment";
import { VoiceMediaProviderError } from "../media-provider";
import { OpenAiRealtimeFixtureAdapter } from "../providers/native-voice/native-voice-adapter";
import type { VoiceDialogueProvider } from "./voice-dialogue-provider";
import {
  OpenAiRealtimeDuplexSession,
  DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE,
} from "../providers/native-voice/openai-realtime-duplex-session";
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

export interface NativeVoiceDuplexSessionFactoryConfig {
  env?: NodeJS.ProcessEnv;
  /** A real network transport capable of the documented `Authorization:
   * Bearer` header -- no such implementation exists anywhere in this repo
   * yet (`openai-realtime-duplex-session.ts`'s own doc: the platform
   * `WebSocket` global cannot set custom headers). `server.ts`'s own
   * `main()` passes its own test-only injection seam through here, the
   * same convention `callAuthorityVerifier`/`recordingSource` already
   * use there. Absent in every real invocation today, which keeps this
   * composition's result `undefined` regardless of any env var below --
   * the same unconfigured/unverified default every other provider seam
   * in this worker already preserves. */
  transportFactory?: NativeVoiceTransportFactory;
}

/**
 * Builds `attachNativeVoiceCallBridge`'s `createDuplexSession` factory
 * (`../server/native-voice-route.ts`) from environment configuration --
 * the entry-point seam `server.ts`'s own `main()` previously left
 * unfilled (UV-NATIVE-002 review r4: `1017-native-4ec62719f-exact-
 * review.json`'s `cli_supplies_factory: false`), so the native route
 * (`composeNativeVoiceRoute`'s own guard) had no way to ever actually
 * create a session even when an operator explicitly enabled it via
 * `VOICE_NATIVE_ROUTE_ENABLED`.
 *
 * Returns `undefined` -- the existing ASR/TTS path stays the only route --
 * unless BOTH a real transport factory is supplied (never constructed
 * here; see `transportFactory`'s own doc) AND an authorization token is
 * configured. Neither exists in any environment this worker runs in
 * today, so this always returns `undefined` there regardless of
 * `VOICE_NATIVE_ROUTE_ENABLED` -- exactly the same unconfigured/unverified
 * default `composeNativeVoiceRoute` and every other provider seam in this
 * worker already preserve.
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
  const transportFactory = config.transportFactory;
  if (!transportFactory) return undefined;
  const token = env.VOICE_NATIVE_REALTIME_API_KEY?.trim();
  if (!token) return undefined;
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
