import { describe, expect, it, vi } from "vitest";
import { getAsteriskWavPcm } from "../../../apps/voice-media-worker/src/recording/asterisk-wav";
import {
  GoogleCloudTtsAdapter,
  OpenAiSpeechTtsAdapter,
  composeConfirmationTtsProvider,
  downsamplePcm16To8kHz,
  encodeAsteriskWavFromPcm16,
  normalizeWavToAsterisk8k,
} from "../../../apps/voice-media-worker/src/server/provider-composition";
import { computeVoiceRuntimeReadiness } from "../../../apps/voice-media-worker/src/server";
import {
  createNativeDuplexConfirmationReadbackAudioPlayer,
  createNativeToolCallExecutor,
} from "../../../apps/voice-media-worker/src/server/native-confirmation-wiring";
import type {
  NativeAudioDuplexSession,
  NativeVoiceDuplexEvent,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import type { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

function makePcm16(sampleCount: number, amplitude = 1000): Uint8Array {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

describe("VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209: TTS adapters, readiness, and duplex readback boundaries", () => {
  it("OpenAiSpeechTtsAdapter downsamples 24kHz PCM to valid 8kHz Asterisk WAV and fails closed on HTTP/audio errors", async () => {
    const pcm24k = makePcm16(960);
    const fetchMock = vi.fn(
      async () =>
        new Response(Buffer.from(pcm24k), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
    );

    const adapter = new OpenAiSpeechTtsAdapter({
      apiKey: "sk-test",
      endpoint: "https://api.openai.com/v1/audio/speech",
      model: "gpt-4o-mini-tts",
      voice: "shimmer",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(adapter.isProductionCapable).toBe(true);

    const wav = await adapter.synthesizeWav(
      { sessionId: "sess-1", text: "確認行程" },
      new AbortController().signal,
    );
    const pcm8k = getAsteriskWavPcm(wav, "closed");
    expect(pcm8k).not.toBeNull();
    expect(pcm8k!.byteLength).toBe(320 * 2);

    const failingAdapter = new OpenAiSpeechTtsAdapter({
      apiKey: "sk-test",
      endpoint: "https://api.openai.com/v1/audio/speech",
      model: "gpt-4o-mini-tts",
      voice: "shimmer",
      fetchImpl: (async () =>
        new Response("unauthorized", {
          status: 401,
        })) as unknown as typeof fetch,
    });
    await expect(
      failingAdapter.synthesizeWav({ sessionId: "sess-1", text: "確認行程" }),
    ).rejects.toThrow("status 401");
  });

  it("GoogleCloudTtsAdapter normalizes LINEAR16 WAV (including non-44-byte RIFF with LIST chunk) and raw PCM16 to closed Asterisk 8kHz WAV", async () => {
    const rawPcm8k = makePcm16(160);
    // Construct a RIFF WAVE with an extra LIST chunk before data.
    const listBody = Buffer.from("INFOICMT1234", "latin1");
    const totalRiff =
      4 + (8 + 16) + (8 + listBody.byteLength) + (8 + rawPcm8k.byteLength);
    const wavWithList = Buffer.alloc(8 + totalRiff);
    let offset = 0;
    wavWithList.write("RIFF", offset, "latin1");
    offset += 4;
    wavWithList.writeUInt32LE(totalRiff, offset);
    offset += 4;
    wavWithList.write("WAVE", offset, "latin1");
    offset += 4;
    wavWithList.write("fmt ", offset, "latin1");
    offset += 4;
    wavWithList.writeUInt32LE(16, offset);
    offset += 4;
    wavWithList.writeUInt16LE(1, offset);
    offset += 2;
    wavWithList.writeUInt16LE(1, offset);
    offset += 2;
    wavWithList.writeUInt32LE(8000, offset);
    offset += 4;
    wavWithList.writeUInt32LE(16000, offset);
    offset += 4;
    wavWithList.writeUInt16LE(2, offset);
    offset += 2;
    wavWithList.writeUInt16LE(16, offset);
    offset += 2;
    wavWithList.write("LIST", offset, "latin1");
    offset += 4;
    wavWithList.writeUInt32LE(listBody.byteLength, offset);
    offset += 4;
    listBody.copy(wavWithList, offset);
    offset += listBody.byteLength;
    wavWithList.write("data", offset, "latin1");
    offset += 4;
    wavWithList.writeUInt32LE(rawPcm8k.byteLength, offset);
    offset += 4;
    wavWithList.set(rawPcm8k, offset);

    const tokenSource = {
      getAccessToken: vi.fn(async () => "ya29.meta-token"),
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            audioContent: wavWithList.toString("base64"),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const adapter = new GoogleCloudTtsAdapter({
      project: "drts-dev-devcc-20260825",
      endpoint: "https://texttospeech.googleapis.com/v1/text:synthesize",
      languageCode: "zh-TW",
      tokenSource,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const normalized = await adapter.synthesizeWav(
      { sessionId: "sess-1", text: "確認取消訂單" },
      new AbortController().signal,
    );
    expect(tokenSource.getAccessToken).toHaveBeenCalledOnce();
    const pcm = getAsteriskWavPcm(normalized, "closed");
    expect(pcm).not.toBeNull();
    expect(pcm!.byteLength).toBe(rawPcm8k.byteLength);

    // Raw 8kHz PCM also wraps cleanly; truncated WAV fails closed.
    const wrappedRaw = normalizeWavToAsterisk8k(rawPcm8k);
    expect(getAsteriskWavPcm(wrappedRaw, "closed")?.byteLength).toBe(
      rawPcm8k.byteLength,
    );
    expect(() =>
      normalizeWavToAsterisk8k(
        wavWithList.subarray(0, wavWithList.byteLength - 10),
      ),
    ).toThrow(/exceeds payload size/i);

    // Stereo 16kHz -> mono 8kHz downsample helper
    const stereo16k = makePcm16(640); // 320 stereo frames -> 160 mono 8k frames
    const down = downsamplePcm16To8kHz(stereo16k, 16_000, 2);
    expect(down.byteLength).toBe(160 * 2);
    expect(
      getAsteriskWavPcm(encodeAsteriskWavFromPcm16(down), "closed"),
    ).not.toBeNull();
  });

  it("composeConfirmationTtsProvider enforces strict URLs, explicit modes, and fail-closed defaults", () => {
    expect(
      composeConfirmationTtsProvider({
        env: {
          VOICE_CONFIRMATION_READBACK_MODE: "disabled",
          OPENAI_API_KEY: "sk-1",
          VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        },
      }),
    ).toMatchObject({
      productionCapable: false,
      providerName: "none",
    });

    expect(
      composeConfirmationTtsProvider({
        env: {
          VOICE_CONFIRMATION_READBACK_MODE: "bogus",
          OPENAI_API_KEY: "sk-1",
          VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        },
      }),
    ).toMatchObject({
      productionCapable: false,
      providerName: "none",
    });

    // Strict env rejects insecure http:// endpoint override.
    expect(
      composeConfirmationTtsProvider({
        env: {
          DRTS_ENV: "production",
          VOICE_CONFIRMATION_TTS_PROVIDER: "openai",
          OPENAI_API_KEY: "sk-1",
          VOICE_CONFIRMATION_TTS_URL: "http://insecure.example.invalid/speech",
        },
      }),
    ).toMatchObject({
      productionCapable: false,
      providerName: "none",
    });

    // Hosted auto mode with Gemini Live selects Google Cloud TTS.
    const gcpAuto = composeConfirmationTtsProvider({
      env: {
        VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "gemini_live",
        VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
        VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
      },
    });
    expect(gcpAuto.productionCapable).toBe(true);
    expect(gcpAuto.providerName).toBe("google_cloud_tts");
  });

  it("computeVoiceRuntimeReadiness reports not-ready with explicit reason when confirmation readback is absent", () => {
    expect(
      computeVoiceRuntimeReadiness({
        legacyCompositionCapable: false,
        legacyNotCapableReason: "twm_unconfigured",
        nativeRouteEnabled: true,
        hasNativeDuplexSessionFactory: true,
        hasPbxGateway: true,
        hasVoiceApiClient: true,
        hasConfirmationReadbackPlayer: false,
      }),
    ).toEqual({
      productionCapable: false,
      notCapableReason:
        "Native voice route is enabled, but confirmation readback playback is not configured; transactional confirmations cannot be armed.",
    });
  });

  it("createNativeDuplexConfirmationReadbackAudioPlayer fails closed when provider emits zero audio or terminates with error, and always terminates isolated session", async () => {
    const terminated = vi.fn();
    const makeEmptyDuplex = (): NativeAudioDuplexSession => {
      const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
      return {
        candidateId: "openai_realtime",
        supportsInputTranscript: false,
        connect: async () => undefined,
        reconnect: async () => undefined,
        sendAudioFrame: vi.fn(),
        commitInput: vi.fn(),
        clearInput: vi.fn(),
        requestResponse: () => {
          queueMicrotask(() => {
            for (const l of listeners) {
              l({
                kind: "response_terminal",
                responseId: "resp-empty",
                status: "completed",
              });
            }
          });
        },
        appendApplicationEvent: vi.fn(),
        cancelResponse: vi.fn(),
        truncate: vi.fn(),
        terminate: terminated,
        onEvent: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        isConnected: () => true,
        isTerminated: () => false,
      };
    };

    const pbx = {
      sendAudio: vi.fn(),
      capturePlaybackFence: vi.fn(() => ({
        connectionId: "c-1",
        generation: 1,
      })),
      awaitPlaybackBoundary: vi.fn(),
      isRecordingNoticeCurrent: vi.fn(() => true),
    };

    const player = createNativeDuplexConfirmationReadbackAudioPlayer(pbx, () =>
      makeEmptyDuplex(),
    );

    const played = await player(
      {
        sessionId: "sess-1",
        confirmationId: "conf-empty",
        text: "確認行程",
        result: {
          tool: "present_confirmation",
          outcome: "ok",
          data: { confirmation_id: "conf-empty" },
          correlation_ref: "corr-1",
        },
      },
      new AbortController().signal,
    );

    expect(played).toBe(false);
    expect(pbx.sendAudio).not.toHaveBeenCalled();
    expect(terminated).toHaveBeenCalledWith("closed_by_caller");
  });

  it("createNativeDuplexConfirmationReadbackAudioPlayer emits 0 unhandledRejections on abort/error/ended/cancelled before session_ready or during synthesis when isConnected() is true", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const flushTimers = () =>
      new Promise<void>((resolve) => setImmediate(resolve));

    const makeControllableDuplex = (options: {
      connectedImmediately: boolean;
      onConnect?: (
        emit: (event: NativeVoiceDuplexEvent) => void,
        abort: () => void,
      ) => void;
      onRequestResponse?: (
        emit: (event: NativeVoiceDuplexEvent) => void,
        abort: () => void,
      ) => void;
    }) => {
      const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
      const terminated = vi.fn();
      const emit = (event: NativeVoiceDuplexEvent) => {
        for (const l of listeners) l(event);
      };
      let abortFn: () => void = () => undefined;
      const session: NativeAudioDuplexSession = {
        candidateId: "openai_realtime",
        supportsInputTranscript: false,
        connect: async () => {
          options.onConnect?.(emit, () => abortFn());
        },
        reconnect: async () => undefined,
        sendAudioFrame: vi.fn(),
        commitInput: vi.fn(),
        clearInput: vi.fn(),
        requestResponse: () => {
          options.onRequestResponse?.(emit, () => abortFn());
        },
        appendApplicationEvent: vi.fn(),
        cancelResponse: vi.fn(),
        truncate: vi.fn(),
        terminate: terminated,
        onEvent: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        isConnected: () => options.connectedImmediately,
        isTerminated: () => false,
      };
      return {
        session,
        terminated,
        setAbort: (fn: () => void) => {
          abortFn = fn;
        },
      };
    };

    const pbx = {
      sendAudio: vi.fn(),
      capturePlaybackFence: vi.fn(() => ({
        connectionId: "c-f1",
        generation: 1,
      })),
      awaitPlaybackBoundary: vi.fn(),
      isRecordingNoticeCurrent: vi.fn(() => true),
    };

    const runScenario = async (
      name: string,
      opts: Parameters<typeof makeControllableDuplex>[0],
    ) => {
      const ctrl = new AbortController();
      const duplex = makeControllableDuplex(opts);
      duplex.setAbort(() => ctrl.abort());
      const player = createNativeDuplexConfirmationReadbackAudioPlayer(
        pbx,
        () => duplex.session,
      );
      const result = await player(
        {
          sessionId: `sess-${name}`,
          confirmationId: `conf-${name}`,
          text: "確認取消訂單嗎？",
          result: {
            tool: "present_confirmation",
            outcome: "ok",
            data: { confirmation_id: `conf-${name}` },
            correlation_ref: `corr-${name}`,
          },
        },
        ctrl.signal,
      );
      await flushTimers();
      expect(result).toBe(false);
      expect(duplex.terminated).toHaveBeenCalledWith("closed_by_caller");
    };

    try {
      // 1) Abort before session_ready (isConnected() === false)
      await runScenario("abort-before-ready", {
        connectedImmediately: false,
        onConnect: (_emit, abort) => {
          queueMicrotask(() => abort());
        },
      });

      // 2) Provider error before session_ready (isConnected() === false)
      await runScenario("error-before-ready", {
        connectedImmediately: false,
        onConnect: (emit) => {
          queueMicrotask(() =>
            emit({
              kind: "error",
              code: "provider_error",
              message: "realtime failure",
            }),
          );
        },
      });

      // 3) Abort during synthesis when isConnected() === true (readyPromise never awaited)
      await runScenario("abort-while-connected", {
        connectedImmediately: true,
        onRequestResponse: (_emit, abort) => {
          queueMicrotask(() => abort());
        },
      });

      // 4) Provider error during synthesis when isConnected() === true
      await runScenario("error-while-connected", {
        connectedImmediately: true,
        onRequestResponse: (emit) => {
          queueMicrotask(() =>
            emit({
              kind: "error",
              code: "provider_error",
              message: "synthesis error",
            }),
          );
        },
      });

      // 5) Provider ended/cancelled during synthesis when isConnected() === true
      await runScenario("ended-while-connected", {
        connectedImmediately: true,
        onRequestResponse: (emit) => {
          queueMicrotask(() =>
            emit({ kind: "ended", reason: "closed_by_provider" }),
          );
        },
      });

      await runScenario("cancelled-while-connected", {
        connectedImmediately: true,
        onRequestResponse: (emit) => {
          queueMicrotask(() =>
            emit({ kind: "cancelled", responseId: "resp-cancelled" }),
          );
        },
      });

      expect(unhandled).toEqual([]);
      expect(pbx.sendAudio).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("createNativeDuplexConfirmationReadbackAudioPlayer does not send stale PBX frames if playback fence becomes non-current during synthesis", async () => {
    let noticeCurrent = true;
    const listeners = new Set<(event: NativeVoiceDuplexEvent) => void>();
    const duplex: NativeAudioDuplexSession = {
      candidateId: "openai_realtime",
      supportsInputTranscript: false,
      connect: async () => undefined,
      reconnect: async () => undefined,
      sendAudioFrame: vi.fn(),
      commitInput: vi.fn(),
      clearInput: vi.fn(),
      requestResponse: () => {
        // Simulate barge-in / flush invalidating the playback fence while synthesis is running.
        noticeCurrent = false;
        queueMicrotask(() => {
          for (const l of listeners) {
            l({
              kind: "audio_output",
              responseId: "resp-stale-synth",
              itemId: "item-stale-synth",
              outputIndex: 0,
              contentIndex: 0,
              sequence: 1,
              audio: new Uint8Array(320).fill(0x2a),
            });
            l({
              kind: "response_terminal",
              responseId: "resp-stale-synth",
              status: "completed",
            });
          }
        });
      },
      appendApplicationEvent: vi.fn(),
      cancelResponse: vi.fn(),
      truncate: vi.fn(),
      terminate: vi.fn(),
      onEvent: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      isConnected: () => true,
      isTerminated: () => false,
    };

    const pbx = {
      sendAudio: vi.fn(),
      capturePlaybackFence: vi.fn(() => ({
        connectionId: "c-stale",
        generation: 1,
      })),
      awaitPlaybackBoundary: vi.fn(),
      isRecordingNoticeCurrent: vi.fn(() => noticeCurrent),
    };

    const player = createNativeDuplexConfirmationReadbackAudioPlayer(
      pbx,
      () => duplex,
    );

    const played = await player(
      {
        sessionId: "sess-stale-synth",
        confirmationId: "conf-stale-synth",
        text: "確認從台北車站搭車嗎？",
        result: {
          tool: "present_confirmation",
          outcome: "ok",
          data: { confirmation_id: "conf-stale-synth" },
          correlation_ref: "corr-stale",
        },
      },
      new AbortController().signal,
    );

    expect(played).toBe(false);
    expect(pbx.sendAudio).not.toHaveBeenCalled();
    expect(pbx.awaitPlaybackBoundary).not.toHaveBeenCalled();
  });

  it("createNativeToolCallExecutor allows read-only tools while rejecting transactional tools when confirmationReadbackAvailable is false", async () => {
    const apiClient = {
      getSession: vi.fn(async () => ({
        session: {
          voiceSessionId: "sess-1",
          resourceScopeId: "scope-1",
          routeProfileVersion: 1,
          leaseEpoch: 1,
          sessionVersion: 1,
          inputEpoch: 1,
          lastAppliedControlSequence: 0,
        },
      })),
      issueCapability: vi.fn(async () => ({
        token: "tok-1",
        tokenType: "Bearer",
        expiresIn: 60,
        claims: {},
      })),
      executeToolCall: vi.fn(async (_sid, _tok, req) => ({
        tool: req.toolCall.name,
        outcome: "ok" as const,
        data: { bookings: [] },
        correlation_ref: req.trustedContext.providerCallId,
      })),
    } as unknown as Pick<
      VoiceApiClient,
      "getSession" | "issueCapability" | "executeToolCall"
    >;

    const exec = createNativeToolCallExecutor(apiClient, {
      confirmationReadbackAvailable: false,
      confirmationReadbackUnavailableReason: "readback_disabled_test",
    });

    const blocked = await exec(
      "sess-1",
      { name: "present_confirmation", args: { proposal_ref: "prop-1" } },
      "call-1",
      new AbortController().signal,
    );
    expect(blocked.outcome).toBe("unavailable");
    expect(blocked.error_code).toBe("CAPABILITY_UNAVAILABLE");
    expect(blocked.error_message).toBe("readback_disabled_test");
    expect(blocked.suggested_next_actions).toEqual(["request_handoff"]);
    expect(apiClient.executeToolCall).not.toHaveBeenCalled();

    const readOk = await exec(
      "sess-1",
      { name: "list_bookings", args: {} },
      "call-2",
      new AbortController().signal,
    );
    expect(readOk.outcome).toBe("ok");
    expect(apiClient.executeToolCall).toHaveBeenCalledOnce();
  });
});
