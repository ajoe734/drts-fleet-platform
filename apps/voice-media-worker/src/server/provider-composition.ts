import {
  SandboxSpeechToTextAdapter,
  SandboxTextToSpeechAdapter,
  VoiceMediaProviderError,
  createUnconfiguredSpeechToTextAdapter,
  createUnconfiguredTextToSpeechAdapter,
  type VoiceTextToSpeechAdapter,
  type VoiceTtsPlaybackHandle,
  type VoiceTtsSynthesizeRequest,
} from "../media-provider";
import {
  TwmAsrNetworkAdapter,
  TwmTtsNetworkAdapter,
  type TwmHttpResponse,
  type TwmHttpTransport,
  type TwmWebSocketEvent,
  type TwmWebSocketFactory,
  type TwmWebSocketLike,
} from "../providers/twm/twm-network-client";
import type { TwmAsrRouteProfile } from "../providers/twm/twm-adapter";
import {
  ASTERISK_WAV_HEADER_BYTES,
  ASTERISK_WAV_SAMPLE_BYTES,
  ASTERISK_WAV_SAMPLE_RATE,
  getAsteriskWavPcm,
} from "../recording/asterisk-wav";
import { isStrictVoiceMediaEnvironment } from "./environment";
import type { VoiceSessionProviderFactory } from "./session-composer";
import {
  GoogleMetadataVertexAiAccessTokenSource,
  type VertexAiAccessTokenSource,
} from "./workload-identity-token-source";

/**
 * Composes this worker's per-session ASR/TTS provider factory from its
 * actual runtime environment (SD §3.5, §11; see
 * docs/04-uat/audit-voice-runtime-20261002.md). TWM is this design's
 * documented *reference route* -- not yet an awarded vendor (SD §92) -- so
 * `productionCapable` is hardcoded `false` here regardless of whether
 * credentials are configured: no verified TWM account, base URL, or
 * observed voices/models matrix exists yet (UV-EXEC-027/028), and this
 * module must never fabricate that attestation just because a login/HTTP
 * transport can be constructed. A strict (staging/production) environment
 * therefore always fails closed for the "twm" provider here, before any
 * network instance is ever constructed -- same posture `/ready` reports.
 *
 * Every `TWM_*` field is `undefined` in every environment today: no such
 * variable is declared anywhere in this repo's deployment workflows or
 * secrets. A fresh adapter instance is constructed per session (never a
 * shared singleton) because each one owns exactly one stateful WebSocket
 * connection (`TwmAsrNetworkAdapter`) -- reusing one across concurrent
 * sessions would corrupt their ASR state.
 */
export interface VoiceMediaCompositionConfig {
  env?: NodeJS.ProcessEnv;
}

export interface VoiceMediaComposition {
  providerFactory: VoiceSessionProviderFactory;
  /** Always `false` today -- see module doc. Drives `/ready`'s honest
   * not-ready posture in a strict environment. */
  productionCapable: boolean;
  notCapableReason: string;
}

const TWM_NOT_CAPABLE_REASON =
  "The 'twm' ASR/TTS provider is wired (SD §11 reference route) but is never production-capable: no verified TWM account, base URL, or observed voices/models matrix exists yet (UV-EXEC-027/028). See docs/04-uat/audit-voice-runtime-20261002.md.";

class NativeTwmWebSocket implements TwmWebSocketLike {
  constructor(private readonly socket: WebSocket) {}

  send(data: Uint8Array | string): void {
    this.socket.send(data);
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: TwmWebSocketEvent) => void,
  ): void {
    this.socket.addEventListener(type, (event: Event) => {
      listener({ data: (event as MessageEvent).data });
    });
  }
}

function buildTwmHttpTransport(baseUrl: string): TwmHttpTransport {
  return async (method, path, init) => {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      ...(init?.headers !== undefined ? { headers: init.headers } : {}),
      ...(init?.body !== undefined ? { body: init.body } : {}),
      ...(init?.signal !== undefined ? { signal: init.signal } : {}),
    });
    return response as unknown as TwmHttpResponse;
  };
}

function buildTwmWebSocketFactory(): TwmWebSocketFactory {
  return (url: string) => new NativeTwmWebSocket(new WebSocket(url));
}

interface TwmAccountConfig {
  accountId: string;
  accountSecret: string;
  apiBaseUrl: string;
}

/** Reads the TWM account configuration seam. Every field is `undefined` in
 * every environment today (see module doc). This function only defines
 * where a future authorized procurement/credential would be read from; it
 * never invents a value. */
function readTwmAccountConfig(
  env: NodeJS.ProcessEnv,
): TwmAccountConfig | undefined {
  const accountId = env.TWM_ACCOUNT_ID?.trim();
  const accountSecret = env.TWM_ACCOUNT_SECRET?.trim();
  const apiBaseUrl = env.TWM_API_BASE_URL?.trim();
  if (!accountId || !accountSecret || !apiBaseUrl) return undefined;
  return { accountId, accountSecret, apiBaseUrl };
}

/** `accountCapabilityVerified` stays hardcoded `false` here for the same
 * reason `productionCapable` does (see module doc) regardless of what
 * `TWM_ASR_MODEL_NAME` etc. are set to. */
function buildTwmAsrProfile(env: NodeJS.ProcessEnv): TwmAsrRouteProfile {
  const sampleRateHz = Number(env.TWM_ASR_SAMPLE_RATE_HZ ?? 16_000);
  return {
    modelName: env.TWM_ASR_MODEL_NAME?.trim() || "unconfigured",
    audioType:
      env.TWM_ASR_AUDIO_TYPE === "g711_ulaw" ? "g711_ulaw" : "pcm_s16le",
    sampleRateHz: sampleRateHz === 8_000 ? 8_000 : 16_000,
    timeouts: {
      minSilenceDurMs: 500,
      maxPacketLossDurSec: 2,
      noSpeechTimeoutMs: 5_000,
      idleTimeoutMs: 30_000,
      maxDurationMs: 600_000,
      eosDrainMs: 2_000,
    },
    accountCapabilityVerified: false,
  };
}

function buildTwmAdapters(
  twmAccount: TwmAccountConfig,
  env: NodeJS.ProcessEnv,
): ReturnType<VoiceSessionProviderFactory["createAdapters"]> {
  return {
    asrAdapter: new TwmAsrNetworkAdapter(
      buildTwmHttpTransport(twmAccount.apiBaseUrl),
      buildTwmWebSocketFactory(),
      {
        accountId: twmAccount.accountId,
        accountSecret: twmAccount.accountSecret,
      },
      buildTwmAsrProfile(env),
      false,
    ),
    ttsAdapter: new TwmTtsNetworkAdapter(
      buildTwmHttpTransport(twmAccount.apiBaseUrl),
      {
        accountId: twmAccount.accountId,
        accountSecret: twmAccount.accountSecret,
      },
      // No verified voices/models matrix exists (see module doc) -- an
      // empty list is honest: `buildSynthesisRequest` fails closed for
      // every language rather than routing to a fabricated voice.
      [],
      false,
    ),
  };
}

export function composeVoiceMediaProviders(
  config: VoiceMediaCompositionConfig = {},
): VoiceMediaComposition {
  const env = config.env ?? process.env;
  const productionMode = isStrictVoiceMediaEnvironment(env);
  const requestedProviderName = env.VOICE_MEDIA_PROVIDER_NAME?.trim() || "twm";
  const twmAccount = readTwmAccountConfig(env);

  // Stateless, so a single shared instance across sessions is safe.
  const sandboxAsr = new SandboxSpeechToTextAdapter();
  const sandboxTts = new SandboxTextToSpeechAdapter();

  const providerFactory: VoiceSessionProviderFactory = {
    createAdapters(sessionId: string) {
      if (requestedProviderName === "twm") {
        if (productionMode) {
          // Same fail-closed policy the CTI adapter and
          // `VoiceMediaProviderRegistry` already enforce elsewhere: a
          // strict environment never falls back to an unverified
          // provider, and "twm" is never production-capable (module
          // doc) -- fail before constructing any network instance.
          throw new VoiceMediaProviderError(
            "VOICE_MEDIA_PROVIDER_NOT_CONFIGURED",
            TWM_NOT_CAPABLE_REASON,
            { requestedProviderName, sessionId },
          );
        }
        if (!twmAccount) {
          return {
            asrAdapter: createUnconfiguredSpeechToTextAdapter("twm"),
            ttsAdapter: createUnconfiguredTextToSpeechAdapter("twm"),
          };
        }
        return buildTwmAdapters(twmAccount, env);
      }
      if (requestedProviderName === "sandbox") {
        if (productionMode) {
          throw new VoiceMediaProviderError(
            "VOICE_MEDIA_PROVIDER_NOT_CONFIGURED",
            "No production-capable media provider is configured; refusing to fall back to the sandbox fixture.",
            { requestedProviderName, sessionId },
          );
        }
        return { asrAdapter: sandboxAsr, ttsAdapter: sandboxTts };
      }
      throw new VoiceMediaProviderError(
        "VOICE_MEDIA_PROVIDER_UNKNOWN",
        `Media provider '${requestedProviderName}' is not registered.`,
        { requestedProviderName, sessionId },
      );
    },
  };

  return {
    providerFactory,
    productionCapable: false,
    notCapableReason: TWM_NOT_CAPABLE_REASON,
  };
}

// ---------------------------------------------------------------------------
// Production Confirmation Readback TTS Composition
// ---------------------------------------------------------------------------

const DEFAULT_OPENAI_TTS_ENDPOINT = "https://api.openai.com/v1/audio/speech";
const DEFAULT_OPENAI_TTS_MODEL = "gpt-4o-mini-tts";
const DEFAULT_OPENAI_TTS_VOICE = "shimmer";
const OPENAI_PCM_SAMPLE_RATE_HZ = 24_000;
const DEFAULT_GOOGLE_CLOUD_TTS_ENDPOINT =
  "https://texttospeech.googleapis.com/v1/text:synthesize";
const DEFAULT_CONFIRMATION_TTS_TIMEOUT_MS = 15_000;
const MAX_CONFIRMATION_TTS_AUDIO_MS = 30_000;
const MAX_ASTERISK_WAV_BYTES =
  ASTERISK_WAV_HEADER_BYTES +
  ((ASTERISK_WAV_SAMPLE_RATE * MAX_CONFIRMATION_TTS_AUDIO_MS) / 1_000) *
    ASTERISK_WAV_SAMPLE_BYTES;

export interface ConfirmationTtsAdapter extends VoiceTextToSpeechAdapter {
  synthesizeWav(
    request: { sessionId: string; text: string; languageCode?: string },
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
}

export interface ConfirmationTtsCompositionConfig {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  vertexTokenSource?: VertexAiAccessTokenSource;
}

export interface ConfirmationTtsComposition {
  readonly adapter: ConfirmationTtsAdapter | undefined;
  readonly providerName: "openai_tts" | "google_cloud_tts" | "none";
  readonly productionCapable: boolean;
  readonly notCapableReason: string | undefined;
}

export function encodeAsteriskWavFromPcm16(pcm8k: Uint8Array): Uint8Array {
  const byteRate = ASTERISK_WAV_SAMPLE_RATE * ASTERISK_WAV_SAMPLE_BYTES;
  if (
    pcm8k.byteLength < byteRate / 1_000 ||
    pcm8k.byteLength % ASTERISK_WAV_SAMPLE_BYTES !== 0
  ) {
    throw new VoiceMediaProviderError(
      "VOICE_CONFIRMATION_TTS_INVALID_AUDIO",
      "Confirmation TTS PCM audio is empty or unaligned.",
    );
  }
  const totalBytes = ASTERISK_WAV_HEADER_BYTES + pcm8k.byteLength;
  if (totalBytes > MAX_ASTERISK_WAV_BYTES) {
    throw new VoiceMediaProviderError(
      "VOICE_CONFIRMATION_TTS_AUDIO_TOO_LONG",
      "Confirmation TTS audio exceeds maximum allowed readback duration.",
    );
  }
  const buffer = Buffer.alloc(totalBytes);
  buffer.write("RIFF", 0, "latin1");
  buffer.writeUInt32LE(totalBytes - 8, 4);
  buffer.write("WAVEfmt ", 8, "latin1");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(ASTERISK_WAV_SAMPLE_RATE, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(ASTERISK_WAV_SAMPLE_BYTES, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "latin1");
  buffer.writeUInt32LE(pcm8k.byteLength, 40);
  buffer.set(pcm8k, ASTERISK_WAV_HEADER_BYTES);
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

export function downsamplePcm16To8kHz(
  pcm: Uint8Array,
  sourceSampleRateHz: number,
  channels = 1,
): Uint8Array {
  if (
    sourceSampleRateHz < ASTERISK_WAV_SAMPLE_RATE ||
    channels < 1 ||
    pcm.byteLength % (ASTERISK_WAV_SAMPLE_BYTES * channels) !== 0
  ) {
    throw new VoiceMediaProviderError(
      "VOICE_CONFIRMATION_TTS_INVALID_AUDIO",
      "Confirmation TTS PCM stream has unsupported sample rate, channel count, or alignment.",
    );
  }
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const frameBytes = ASTERISK_WAV_SAMPLE_BYTES * channels;
  const inputFrames = pcm.byteLength / frameBytes;

  // Convert to mono Int16 first if needed.
  const mono = new Int16Array(inputFrames);
  if (channels === 1) {
    for (let i = 0; i < inputFrames; i += 1) {
      mono[i] = view.getInt16(i * 2, true);
    }
  } else {
    for (let i = 0; i < inputFrames; i += 1) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch += 1) {
        sum += view.getInt16(i * frameBytes + ch * 2, true);
      }
      mono[i] = Math.round(sum / channels);
    }
  }

  if (sourceSampleRateHz === ASTERISK_WAV_SAMPLE_RATE) {
    const out = Buffer.alloc(mono.length * 2);
    for (let i = 0; i < mono.length; i += 1) {
      out.writeInt16LE(mono[i]!, i * 2);
    }
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }

  // Exact integer decimation (e.g. 24000 -> 8000 is 3:1, 16000 -> 8000 is 2:1).
  if (sourceSampleRateHz % ASTERISK_WAV_SAMPLE_RATE === 0) {
    const factor = sourceSampleRateHz / ASTERISK_WAV_SAMPLE_RATE;
    const outputFrames = Math.floor(mono.length / factor);
    const out = Buffer.alloc(outputFrames * 2);
    for (let i = 0; i < outputFrames; i += 1) {
      let sum = 0;
      const base = i * factor;
      for (let k = 0; k < factor; k += 1) {
        sum += mono[base + k]!;
      }
      out.writeInt16LE(Math.round(sum / factor), i * 2);
    }
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }

  const ratio = sourceSampleRateHz / ASTERISK_WAV_SAMPLE_RATE;
  const outputFrames = Math.floor(mono.length / ratio);
  const out = Buffer.alloc(outputFrames * 2);
  for (let i = 0; i < outputFrames; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const a = mono[idx] ?? 0;
    const b = mono[Math.min(idx + 1, mono.length - 1)] ?? a;
    out.writeInt16LE(Math.round(a + (b - a) * frac), i * 2);
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function normalizeWavToAsterisk8k(bytes: Uint8Array): Uint8Array {
  if (getAsteriskWavPcm(bytes, "closed") !== null) {
    if (bytes.byteLength > MAX_ASTERISK_WAV_BYTES) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_AUDIO_TOO_LONG",
        "Confirmation TTS WAV exceeds maximum allowed readback duration.",
      );
    }
    return bytes;
  }

  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    buf.byteLength >= 12 &&
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WAVE"
  ) {
    let offset = 12;
    let audioFormat = 0;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let pcmData: Uint8Array | undefined;

    while (offset + 8 <= buf.byteLength) {
      const chunkId = buf.toString("latin1", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const chunkStart = offset + 8;
      if (chunkStart + chunkSize > buf.byteLength) {
        throw new VoiceMediaProviderError(
          "VOICE_CONFIRMATION_TTS_INVALID_AUDIO",
          "Confirmation TTS WAV chunk length exceeds payload size.",
        );
      }
      const chunkEnd = chunkStart + chunkSize;
      if (chunkId === "fmt " && chunkEnd - chunkStart >= 16) {
        audioFormat = buf.readUInt16LE(chunkStart);
        channels = buf.readUInt16LE(chunkStart + 2);
        sampleRate = buf.readUInt32LE(chunkStart + 4);
        bitsPerSample = buf.readUInt16LE(chunkStart + 14);
      } else if (chunkId === "data") {
        pcmData = bytes.subarray(chunkStart, chunkEnd);
      }
      offset = chunkStart + chunkSize + (chunkSize % 2);
    }

    if (audioFormat !== 1 || bitsPerSample !== 16 || !pcmData) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_INVALID_AUDIO",
        "Confirmation TTS WAV must be 16-bit PCM.",
      );
    }
    const pcm8k = downsamplePcm16To8kHz(pcmData, sampleRate, channels);
    return encodeAsteriskWavFromPcm16(pcm8k);
  }

  return encodeAsteriskWavFromPcm16(bytes);
}

function validateTtsEndpointUrl(
  rawUrl: string,
  strict: boolean,
): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (strict && parsed.protocol !== "https:") return undefined;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function buildTimedSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(
    DEFAULT_CONFIRMATION_TTS_TIMEOUT_MS,
  );
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export class OpenAiSpeechTtsAdapter implements ConfirmationTtsAdapter {
  readonly providerName = "openai_tts";
  readonly isProductionCapable = true as const;
  private playbackCounter = 0;

  constructor(
    private readonly options: {
      readonly apiKey: string;
      readonly endpoint: string;
      readonly model: string;
      readonly voice: string;
      readonly fetchImpl?: typeof fetch;
    },
  ) {}

  async synthesizeWav(
    request: { sessionId: string; text: string; languageCode?: string },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const text = request.text.trim();
    if (!text) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_EMPTY_TEXT",
        "Confirmation readback text must not be empty.",
      );
    }
    const effectiveSignal = buildTimedSignal(signal);
    effectiveSignal.throwIfAborted();
    const fetchFn = this.options.fetchImpl ?? fetch;
    const response = await fetchFn(this.options.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.options.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.options.model,
        voice: this.options.voice,
        input: text,
        response_format: "pcm",
      }),
      signal: effectiveSignal,
    });
    if (!response.ok) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_REQUEST_FAILED",
        `OpenAI confirmation TTS request failed with status ${response.status}.`,
        { status: response.status },
      );
    }
    const rawPcm = new Uint8Array(await response.arrayBuffer());
    effectiveSignal.throwIfAborted();
    const pcm8k = downsamplePcm16To8kHz(rawPcm, OPENAI_PCM_SAMPLE_RATE_HZ, 1);
    return encodeAsteriskWavFromPcm16(pcm8k);
  }

  async synthesize(
    request: VoiceTtsSynthesizeRequest,
  ): Promise<VoiceTtsPlaybackHandle> {
    const wav = await this.synthesizeWav({
      sessionId: request.sessionId,
      text: request.text,
      languageCode: request.languageCode,
    });
    this.playbackCounter += 1;
    return {
      playbackId: `openai-tts-${this.playbackCounter}`,
      generation: request.generation,
      audioChunks: [wav],
    };
  }
}

export class GoogleCloudTtsAdapter implements ConfirmationTtsAdapter {
  readonly providerName = "google_cloud_tts";
  readonly isProductionCapable = true as const;
  private playbackCounter = 0;

  constructor(
    private readonly options: {
      readonly project: string;
      readonly endpoint: string;
      readonly languageCode: string;
      readonly voiceName?: string;
      readonly staticToken?: string;
      readonly tokenSource?: VertexAiAccessTokenSource;
      readonly fetchImpl?: typeof fetch;
    },
  ) {}

  async synthesizeWav(
    request: { sessionId: string; text: string; languageCode?: string },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const text = request.text.trim();
    if (!text) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_EMPTY_TEXT",
        "Confirmation readback text must not be empty.",
      );
    }
    const effectiveSignal = buildTimedSignal(signal);
    effectiveSignal.throwIfAborted();
    const accessToken =
      this.options.staticToken?.trim() ||
      (await this.options.tokenSource?.getAccessToken(effectiveSignal))?.trim();
    if (!accessToken) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_AUTH_UNAVAILABLE",
        "Google Cloud confirmation TTS access token is unavailable.",
      );
    }
    effectiveSignal.throwIfAborted();
    const fetchFn = this.options.fetchImpl ?? fetch;
    const response = await fetchFn(this.options.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "x-goog-user-project": this.options.project,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        input: { text },
        voice: {
          languageCode:
            request.languageCode?.trim() || this.options.languageCode,
          ...(this.options.voiceName ? { name: this.options.voiceName } : {}),
        },
        audioConfig: {
          audioEncoding: "LINEAR16",
          sampleRateHertz: ASTERISK_WAV_SAMPLE_RATE,
        },
      }),
      signal: effectiveSignal,
    });
    if (!response.ok) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_REQUEST_FAILED",
        `Google Cloud confirmation TTS request failed with status ${response.status}.`,
        { status: response.status },
      );
    }
    const payload = (await response.json()) as { audioContent?: unknown };
    effectiveSignal.throwIfAborted();
    if (
      typeof payload.audioContent !== "string" ||
      !payload.audioContent.trim()
    ) {
      throw new VoiceMediaProviderError(
        "VOICE_CONFIRMATION_TTS_INVALID_AUDIO",
        "Google Cloud confirmation TTS returned no audioContent.",
      );
    }
    const decoded = new Uint8Array(
      Buffer.from(payload.audioContent.trim(), "base64"),
    );
    return normalizeWavToAsterisk8k(decoded);
  }

  async synthesize(
    request: VoiceTtsSynthesizeRequest,
  ): Promise<VoiceTtsPlaybackHandle> {
    const wav = await this.synthesizeWav({
      sessionId: request.sessionId,
      text: request.text,
      languageCode: request.languageCode,
    });
    this.playbackCounter += 1;
    return {
      playbackId: `gcp-tts-${this.playbackCounter}`,
      generation: request.generation,
      audioChunks: [wav],
    };
  }
}

export function composeConfirmationTtsProvider(
  config: ConfirmationTtsCompositionConfig = {},
): ConfirmationTtsComposition {
  const env = config.env ?? process.env;
  const strict = isStrictVoiceMediaEnvironment(env);
  const readbackMode =
    env.VOICE_CONFIRMATION_READBACK_MODE?.trim().toLowerCase() || "auto";

  if (readbackMode === "disabled") {
    return {
      adapter: undefined,
      providerName: "none",
      productionCapable: false,
      notCapableReason:
        "Confirmation readback is explicitly disabled via VOICE_CONFIRMATION_READBACK_MODE=disabled.",
    };
  }
  if (readbackMode === "native_duplex") {
    return {
      adapter: undefined,
      providerName: "none",
      productionCapable: false,
      notCapableReason:
        "Confirmation readback is configured to use the native duplex audio path instead of HTTP TTS.",
    };
  }
  if (readbackMode !== "auto" && readbackMode !== "tts_only") {
    return {
      adapter: undefined,
      providerName: "none",
      productionCapable: false,
      notCapableReason: `Unsupported VOICE_CONFIRMATION_READBACK_MODE '${readbackMode}'; expected 'auto', 'tts_only', 'native_duplex', or 'disabled'.`,
    };
  }

  const explicitProvider =
    env.VOICE_CONFIRMATION_TTS_PROVIDER?.trim().toLowerCase();
  const hostedTransportEnabled =
    env.VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED?.trim().toLowerCase() === "true";

  const customEndpointRaw = env.VOICE_CONFIRMATION_TTS_URL?.trim();
  if (customEndpointRaw && !validateTtsEndpointUrl(customEndpointRaw, strict)) {
    return {
      adapter: undefined,
      providerName: "none",
      productionCapable: false,
      notCapableReason:
        "VOICE_CONFIRMATION_TTS_URL is invalid or not allowed in this environment.",
    };
  }
  const resolveEndpoint = (fallback: string): string | undefined =>
    customEndpointRaw
      ? validateTtsEndpointUrl(customEndpointRaw, strict)
      : fallback;

  const tryOpenAi = (): ConfirmationTtsComposition | undefined => {
    const apiKey =
      env.VOICE_CONFIRMATION_TTS_API_KEY?.trim() ||
      env.VOICE_NATIVE_REALTIME_API_KEY?.trim() ||
      env.OPENAI_API_KEY?.trim();
    if (!apiKey) return undefined;
    const endpoint = resolveEndpoint(DEFAULT_OPENAI_TTS_ENDPOINT);
    if (!endpoint) {
      return {
        adapter: undefined,
        providerName: "none",
        productionCapable: false,
        notCapableReason:
          "VOICE_CONFIRMATION_TTS_URL is invalid or not allowed in this environment.",
      };
    }
    const adapter = new OpenAiSpeechTtsAdapter({
      apiKey,
      endpoint,
      model:
        env.VOICE_CONFIRMATION_TTS_MODEL?.trim() || DEFAULT_OPENAI_TTS_MODEL,
      voice:
        env.VOICE_CONFIRMATION_TTS_VOICE?.trim() || DEFAULT_OPENAI_TTS_VOICE,
      ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    });
    return {
      adapter,
      providerName: "openai_tts",
      productionCapable: true,
      notCapableReason: undefined,
    };
  };

  const tryGoogleCloud = (): ConfirmationTtsComposition | undefined => {
    const project =
      env.VOICE_CONFIRMATION_TTS_GCP_PROJECT?.trim() ||
      env.VOICE_NATIVE_GEMINI_PROJECT?.trim();
    const staticToken =
      env.VOICE_CONFIRMATION_TTS_ACCESS_TOKEN?.trim() ||
      env.VOICE_NATIVE_GEMINI_ACCESS_TOKEN?.trim();
    const useMetadataToken =
      env.VOICE_CONFIRMATION_TTS_USE_METADATA_TOKEN?.trim().toLowerCase() ===
        "true" ||
      env.VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN?.trim().toLowerCase() ===
        "true";
    if (
      !project ||
      (!staticToken && !useMetadataToken && !config.vertexTokenSource)
    ) {
      return undefined;
    }
    const endpoint = resolveEndpoint(DEFAULT_GOOGLE_CLOUD_TTS_ENDPOINT);
    if (!endpoint) {
      return {
        adapter: undefined,
        providerName: "none",
        productionCapable: false,
        notCapableReason:
          "VOICE_CONFIRMATION_TTS_URL is invalid or not allowed in this environment.",
      };
    }
    const tokenSource = staticToken
      ? undefined
      : (config.vertexTokenSource ??
        new GoogleMetadataVertexAiAccessTokenSource());
    const voiceName = env.VOICE_CONFIRMATION_TTS_VOICE?.trim() || undefined;
    const adapter = new GoogleCloudTtsAdapter({
      project,
      endpoint,
      languageCode: env.VOICE_CONFIRMATION_TTS_LANGUAGE?.trim() || "zh-TW",
      ...(voiceName ? { voiceName } : {}),
      ...(staticToken ? { staticToken } : {}),
      ...(tokenSource ? { tokenSource } : {}),
      ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    });
    return {
      adapter,
      providerName: "google_cloud_tts",
      productionCapable: true,
      notCapableReason: undefined,
    };
  };

  if (explicitProvider === "openai" || explicitProvider === "openai_tts") {
    return (
      tryOpenAi() ?? {
        adapter: undefined,
        providerName: "none",
        productionCapable: false,
        notCapableReason:
          "OpenAI confirmation TTS is requested, but no OpenAI API key is configured.",
      }
    );
  }

  if (
    explicitProvider === "google_cloud" ||
    explicitProvider === "google_cloud_tts" ||
    explicitProvider === "gcp"
  ) {
    return (
      tryGoogleCloud() ?? {
        adapter: undefined,
        providerName: "none",
        productionCapable: false,
        notCapableReason:
          "Google Cloud confirmation TTS is requested, but required GCP project or access token source is not configured.",
      }
    );
  }

  if (explicitProvider && explicitProvider !== "auto") {
    return {
      adapter: undefined,
      providerName: "none",
      productionCapable: false,
      notCapableReason: `Confirmation TTS provider '${explicitProvider}' is not supported.`,
    };
  }

  if (!hostedTransportEnabled) {
    return {
      adapter: undefined,
      providerName: "none",
      productionCapable: false,
      notCapableReason:
        "Hosted confirmation TTS is not enabled (VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED is not 'true' and VOICE_CONFIRMATION_TTS_PROVIDER is unset).",
    };
  }

  const nativeProviderMode = env.VOICE_NATIVE_PROVIDER?.trim().toLowerCase();
  if (nativeProviderMode === "gemini_live") {
    return (
      tryGoogleCloud() ??
      tryOpenAi() ?? {
        adapter: undefined,
        providerName: "none",
        productionCapable: false,
        notCapableReason:
          "No production confirmation TTS credentials are configured for Gemini Live.",
      }
    );
  }

  return (
    tryOpenAi() ??
    tryGoogleCloud() ?? {
      adapter: undefined,
      providerName: "none",
      productionCapable: false,
      notCapableReason:
        "No production confirmation TTS credentials (OpenAI or Google Cloud) are configured.",
    }
  );
}
