import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID,
  composeNativeVoiceDuplexSessionFactory,
  composeNativeVoiceDuplexSessionFactoryForProvider,
  createRuntimeHostedNativeVoiceAccess,
} from "../../../apps/voice-media-worker/src/dialogue/dialogue-provider-composition";
import { VoiceMediaOutputFence } from "../../../apps/voice-media-worker/src/media/output-fence";
import type {
  NativeVoiceTransportEvent,
  NativeVoiceTransportLike,
} from "../../../apps/voice-media-worker/src/providers/native-voice/duplex-transport";
import { GeminiLiveDuplexSession } from "../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session";
import { DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE } from "../../../apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session";
import { composeNativeVoiceRoute } from "../../../apps/voice-media-worker/src/server/native-voice-route";
import { GoogleMetadataVertexAiAccessTokenSource } from "../../../apps/voice-media-worker/src/server/workload-identity-token-source";

function createFakeTransportPair(): {
  readonly transport: NativeVoiceTransportLike;
  emitOpen: () => void;
  emitSetupComplete: () => void;
} {
  const listeners = new Map<
    string,
    Array<(event: NativeVoiceTransportEvent) => void>
  >();
  const transport: NativeVoiceTransportLike = {
    send: vi.fn(),
    close: vi.fn(),
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };
  return {
    transport,
    emitOpen: () => {
      for (const listener of listeners.get("open") ?? []) listener({});
    },
    emitSetupComplete: () => {
      for (const listener of listeners.get("message") ?? []) {
        listener({ data: JSON.stringify({ setupComplete: {} }) });
      }
    },
  };
}

describe("Dual native voice provider wiring (Vertex AI Gemini Live + OpenAI Realtime)", () => {
  it("GoogleMetadataVertexAiAccessTokenSource caches tokens, enforces cloud-platform scope, and fails closed on errors", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      expect(String(input)).toContain(
        "scopes=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform&enforce_scopes=true",
      );
      expect(init?.headers).toMatchObject({ "Metadata-Flavor": "Google" });
      return new Response(
        JSON.stringify({ access_token: `vertex-tok-${calls}`, expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const source = new GoogleMetadataVertexAiAccessTokenSource({
      metadataAccessTokenUrl: "http://metadata.test/token",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(await source.getAccessToken()).toBe("vertex-tok-1");
    expect(await source.getAccessToken()).toBe("vertex-tok-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const failingSource = new GoogleMetadataVertexAiAccessTokenSource({
      metadataAccessTokenUrl: "http://metadata.test/token",
      fetchImpl: (async () =>
        new Response("denied", { status: 403 })) as unknown as typeof fetch,
    });
    await expect(failingSource.getAccessToken()).rejects.toThrow(
      "status 403",
    );
  });

  it("GeminiLiveDuplexSession mints fresh Authorization headers on connect and reconnect and fails closed on empty token", async () => {
    const seenAuthHeaders: Array<string | undefined> = [];
    const pairs: Array<ReturnType<typeof createFakeTransportPair>> = [];
    let tokenSeq = 0;

    const session = new GeminiLiveDuplexSession(
      (_url, headers) => {
        seenAuthHeaders.push(headers.Authorization);
        const pair = createFakeTransportPair();
        pairs.push(pair);
        queueMicrotask(() => {
          pair.emitOpen();
          pair.emitSetupComplete();
        });
        return pair.transport;
      },
      {
        url: "wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent",
        headers: {},
        model: `projects/drts-dev-devcc-20260825/locations/us-central1/publishers/google/models/${DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID}`,
        voice: "Aoede",
        getAccessToken: async () => `dyn-tok-${++tokenSeq}`,
      },
    );

    await session.connect();
    await session.reconnect();
    expect(seenAuthHeaders).toEqual(["Bearer dyn-tok-1", "Bearer dyn-tok-2"]);
    session.terminate();

    const emptyTokenSession = new GeminiLiveDuplexSession(
      () => createFakeTransportPair().transport,
      {
        url: "wss://example.invalid/ws",
        headers: {},
        model: "projects/p/locations/l/publishers/google/models/m",
        voice: "Aoede",
        getAccessToken: async () => "   ",
      },
    );
    await expect(emptyTokenSession.connect()).rejects.toThrow(
      "must not be empty",
    );
  });

  it("composeNativeVoiceRoute allows Vertex AI metadata-token mode in strict/production environments", () => {
    expect(
      composeNativeVoiceRoute({
        NODE_ENV: "production",
        DRTS_ENV: "development",
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
        VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
      }),
    ).toEqual({ enabled: true, reason: "" });

    expect(
      composeNativeVoiceRoute({
        NODE_ENV: "production",
        VOICE_NATIVE_ROUTE_ENABLED: "true",
      }),
    ).toMatchObject({ enabled: false });
  });

  it("createRuntimeHostedNativeVoiceAccess allows both Vertex AI Gemini Live and OpenAI Realtime simultaneously in auto mode", () => {
    const controller = new AbortController();
    const dualAccess = createRuntimeHostedNativeVoiceAccess(
      {
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "auto",
        OPENAI_API_KEY: "sk-dual-test",
        VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
        VOICE_NATIVE_GEMINI_LOCATION: "us-central1",
        VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
      },
      controller.signal,
    );
    expect(dualAccess).toBeDefined();
    expect(
      dualAccess!.allowsTarget({
        provider: "openai",
        modelId: DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId,
      }),
    ).toBe(true);
    expect(
      dualAccess!.allowsTarget({
        provider: "gemini_vertex",
        project: "drts-dev-devcc-20260825",
        location: "us-central1",
        modelId: DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID,
        apiVersion: "v1beta1",
      }),
    ).toBe(true);
    expect(
      dualAccess!.allowsTarget({
        provider: "gemini_vertex",
        project: "drts-dev-devcc-20260825",
        location: "us-central1",
        modelId: "gemini-live-2.5-flash",
        apiVersion: "v1beta1",
      }),
    ).toBe(false);

    const vertexOnly = createRuntimeHostedNativeVoiceAccess(
      {
        VOICE_NATIVE_ROUTE_ENABLED: "true",
        VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
        VOICE_NATIVE_PROVIDER: "gemini_live",
        OPENAI_API_KEY: "sk-dual-test",
        VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
        VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
      },
      controller.signal,
    );
    expect(vertexOnly).toBeDefined();
    expect(
      vertexOnly!.allowsTarget({
        provider: "openai",
        modelId: DEFAULT_OPENAI_REALTIME_DUPLEX_PROFILE.modelId,
      }),
    ).toBe(false);
    expect(
      vertexOnly!.allowsTarget({
        provider: "gemini_vertex",
        project: "drts-dev-devcc-20260825",
        location: "us-central1",
        modelId: DEFAULT_GEMINI_LIVE_VERTEX_MODEL_ID,
        apiVersion: "v1beta1",
      }),
    ).toBe(true);
  });

  it("composes OpenAI Realtime and Vertex AI Gemini Live factories side-by-side from a single dual hosted access grant", async () => {
    const env = {
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_PROVIDER: "auto",
      OPENAI_API_KEY: "sk-dual-test",
      VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
      VOICE_NATIVE_GEMINI_LOCATION: "us-central1",
      VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
    } as NodeJS.ProcessEnv;

    const controller = new AbortController();
    const hostedAccess = createRuntimeHostedNativeVoiceAccess(
      env,
      controller.signal,
    );
    expect(hostedAccess).toBeDefined();
    if (!hostedAccess) {
      throw new Error("Expected dual hostedAccess to be defined");
    }
    const fence = new VoiceMediaOutputFence({
      sessionId: "sess-dual",
      scopeId: "scope-dual",
      maxBufferedAudioMs: 2000,
      sink: {
        clear: () => undefined,
        write: () => undefined,
      },
    });

    const geminiFactory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "gemini_live",
      {
        env,
        hostedAccess,
        transportFactory: () => createFakeTransportPair().transport,
        vertexTokenSource: {
          getAccessToken: async () => "vertex-tok",
        },
      },
    );
    const openAiFactory = composeNativeVoiceDuplexSessionFactoryForProvider(
      "openai_realtime",
      {
        env,
        hostedAccess,
        transportFactory: () => createFakeTransportPair().transport,
      },
    );

    expect(geminiFactory).toBeDefined();
    expect(openAiFactory).toBeDefined();
    const geminiSession = geminiFactory!("sess-gemini", fence);
    const openAiSession = openAiFactory!("sess-openai", fence);
    expect(geminiSession.candidateId).toBe("gemini_live");
    expect(openAiSession.candidateId).toBe("openai_realtime");

    // In auto mode with only Vertex configured, composeNativeVoiceDuplexSessionFactory selects gemini_live.
    const vertexOnlyEnv = {
      VOICE_NATIVE_ROUTE_ENABLED: "true",
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_NATIVE_PROVIDER: "auto",
      VOICE_NATIVE_GEMINI_PROJECT: "drts-dev-devcc-20260825",
      VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
    } as NodeJS.ProcessEnv;
    const autoVertexHostedAccess = createRuntimeHostedNativeVoiceAccess(
      vertexOnlyEnv,
      controller.signal,
    );
    expect(autoVertexHostedAccess).toBeDefined();
    if (!autoVertexHostedAccess) {
      throw new Error("Expected autoVertexHostedAccess to be defined");
    }
    const autoVertexFactory = composeNativeVoiceDuplexSessionFactory({
      env: vertexOnlyEnv,
      hostedAccess: autoVertexHostedAccess,
      transportFactory: () => createFakeTransportPair().transport,
      vertexTokenSource: {
        getAccessToken: async () => "vertex-tok-auto",
      },
    });
    expect(autoVertexFactory).toBeDefined();
    expect(autoVertexFactory!("sess-auto", fence).candidateId).toBe(
      "gemini_live",
    );
  });
});
