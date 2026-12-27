import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  VoiceCapabilityTokenEnvelope,
  VoiceRecordingContinuationEvent,
} from "@drts/contracts";

import type {
  AriClient,
  CreateExternalMediaChannelParams,
  CreateSnoopChannelParams,
  RecordChannelParams,
} from "../../../apps/voice-media-worker/src/pbx/ari-client";
import type { AriChannel } from "../../../apps/voice-media-worker/src/pbx/ari-events";
import {
  AriHttpClient,
  AriHttpError,
} from "../../../apps/voice-media-worker/src/pbx/ari-http-client";
import {
  StasisCallController,
  type PbxAdmissionPort,
  type PbxCallAdmission,
  type PbxRecordingAttacher,
} from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { PbxCallAuthorityVerifier } from "../../../apps/voice-media-worker/src/pbx/pbx-call-authority-verifier";
import { attachAuthorizedPbxRecording } from "../../../apps/voice-media-worker/src/server/pbx-recording-attachment";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { VoiceCallTurnCoordinator } from "../../../apps/voice-media-worker/src/dialogue/call-turn-coordinator";
import {
  VoiceSessionService,
  type RecordControlEventCommand,
} from "../../../apps/api/src/modules/voice-booking/voice-session.service";
import type { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceCheckpointRepository } from "../../../apps/api/src/modules/voice-booking/voice-checkpoint.repository";
import { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { FirstPartyVoiceMediaRecordingAdapter } from "../../../apps/api/src/modules/voice-booking/voice-media-recording.adapter";

import { GcsObjectStoreClient } from "../../../apps/voice-media-worker/src/recording/gcs-object-store-client";
import { ObjectStoreRecorderObjectStore } from "../../../apps/voice-media-worker/src/recording/object-store-recorder";
import {
  SealedRecorder,
  RecordingEvidenceError,
  type RecorderIngress,
  type RecordingScope,
} from "../../../apps/voice-media-worker/src/recording/sealed-recorder";
import {
  ImmutableRecordingManifests,
  type RecordingManifestRef,
} from "../../../apps/voice-media-worker/src/recording/immutable-manifest";
import { ConfirmedRecordingManifests } from "../../../apps/voice-media-worker/src/recording/confirmed-manifest";
import type {
  ConfirmationBinding,
  RecordedConfirmationReceipt,
} from "../../../apps/voice-media-worker/src/recording/confirmation-coverage";
import {
  RecordingContinuation,
  type RecordingContinuationSource,
  type RecordingContinuationJournal,
} from "../../../apps/voice-media-worker/src/recording/recording-continuation";
import {
  createVoiceRecordingAdapter,
  createVoiceRecordingContinuation,
} from "../../../apps/voice-media-worker/src/recording/recording-adapter-factory";
import { GoogleMetadataGcsAccessTokenSource } from "../../../apps/voice-media-worker/src/server/workload-identity-token-source";
import { PbxGateway } from "../../../apps/voice-media-worker/src/pbx/pbx-gateway";
import { createPbxRecordingContinuationSource } from "../../../apps/voice-media-worker/src/recording/pbx-recording-source";
import { MEDIA_WEBSOCKET_CONNECTION_ID_VAR } from "../../../apps/voice-media-worker/src/pbx/external-media-protocol";
import type {
  PbxWebSocketEvent,
  PbxWebSocketLike,
} from "../../../apps/voice-media-worker/src/pbx/pbx-websocket-transport";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { resolveRecordingEligibility } from "../../../apps/api/src/modules/voice-booking/voice-pbx-admission.service";

/**
 * UV-REC-002: this worker's shared `node_modules` tree on this VM has no
 * `@aws-sdk/client-s3` link for `apps/voice-media-worker` (confirmed
 * pre-existing and unrelated to this task -- the same gap already breaks
 * `tests/unit/audit-voice-application-wiring-20261003/s3-object-store-
 * client.test.ts`'s own import of `S3ObjectStoreClient` on this machine).
 * `recording-adapter-factory.ts` imports that class unconditionally, so any
 * test importing the factory must replace the module before it is ever
 * evaluated -- this double also lets the GCS-provider tests below assert
 * the S3 client is never constructed when GCS is selected, which is a real
 * behavioral assertion, not just an environment workaround.
 */
const { s3ClientConstructions } = vi.hoisted(() => ({
  s3ClientConstructions: [] as unknown[],
}));
vi.mock(
  "../../../apps/voice-media-worker/src/recording/s3-object-store-client",
  () => ({
    S3ObjectStoreClient: class FakeS3ObjectStoreClient {
      constructor(public readonly config: unknown) {
        s3ClientConstructions.push(config);
      }
      async putObjectVersion(): Promise<never> {
        throw new Error(
          "fake S3ObjectStoreClient was never meant to be called by these tests",
        );
      }
      async getObjectVersion(): Promise<never> {
        throw new Error(
          "fake S3ObjectStoreClient was never meant to be called by these tests",
        );
      }
    },
  }),
);

/**
 * UV-REC-002 `main()`-wiring fixtures (review finding
 * `1302-rec-002-normal-worker-entry-gap.json`). `main()` itself binds a
 * real HTTP server and real SIGTERM/SIGINT handlers, neither of which these
 * tests want to actually do -- `MediaWorkerServer` is replaced with a
 * config-capturing double (same convention the S3 double above already
 * uses), and `createPbxGatewayFromEnv`/`createVoiceApiClient` with
 * per-test-settable fixtures, while every other export of their own
 * modules (notably the real `PbxGateway` class other describes below
 * construct directly) stays real via `vi.importActual`.
 */
const { pbxGatewayHolder, voiceApiClientHolder, mediaWorkerServerConfigs } =
  vi.hoisted(() => ({
    pbxGatewayHolder: { current: undefined as unknown },
    voiceApiClientHolder: { current: undefined as unknown },
    mediaWorkerServerConfigs: [] as unknown[],
  }));
vi.mock("../../../apps/voice-media-worker/src/pbx/pbx-gateway", async () => {
  const actual = await vi.importActual<
    typeof import("../../../apps/voice-media-worker/src/pbx/pbx-gateway")
  >("../../../apps/voice-media-worker/src/pbx/pbx-gateway");
  return {
    ...actual,
    createPbxGatewayFromEnv: () => pbxGatewayHolder.current,
  };
});
vi.mock(
  "../../../apps/voice-media-worker/src/server/media-worker-server",
  () => ({
    MediaWorkerServer: class FakeMediaWorkerServer {
      constructor(config: unknown) {
        mediaWorkerServerConfigs.push(config);
      }
      async start(): Promise<number> {
        return 0;
      }
      async drain(): Promise<{ drainedSessions: number; timedOut: boolean }> {
        return { drainedSessions: 0, timedOut: false };
      }
    },
  }),
);
vi.mock(
  "../../../apps/voice-media-worker/src/server/voice-api-client-factory",
  () => ({ createVoiceApiClient: () => voiceApiClientHolder.current }),
);

/** Minimal fixture satisfying everything `main()` itself calls directly on
 * a configured `pbxGateway` (`.on`/`.start`/`.stop`) -- a real `PbxGateway`
 * is deliberately NOT used here (its own real ARI/WS wiring is exercised
 * by the "createPbxRecordingContinuationSource" describe below instead);
 * these `main()`-level tests only care whether `createVoiceRecordingContinuation`
 * is reached with a real `source`, not about ARI event delivery. */
function createFixturePbxGateway(): EventEmitter & {
  start(): void;
  stop(): void;
} {
  const gateway = new EventEmitter() as EventEmitter & {
    start(): void;
    stop(): void;
  };
  gateway.start = () => {};
  gateway.stop = () => {};
  return gateway;
}

const FIXTURE_METADATA_TOKEN = "fixture-metadata-server-access-token";
const GCS_DEVSTORAGE_SCOPE =
  "https://www.googleapis.com/auth/devstorage.read_write";

function md5Base64(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

interface RecordedCall {
  method: string;
  url: URL;
  headers: Headers;
}

interface StoredGeneration {
  body: Uint8Array<ArrayBuffer>;
  metadata: Record<string, string>;
  updatedAt: Date;
}

const METADATA_HEADER_PREFIX = "x-goog-meta-";

/**
 * Trimmed copy of `uv-rec-001.test.ts`'s own `FakeGcsStorage` (that file's
 * doc: an in-memory stand-in for the GCS XML API surface
 * `GcsObjectStoreClient` actually calls). UV-REC-002 exercises the layers
 * built on top of that client (`RecordingContinuation`,
 * `ConfirmedRecordingManifests`), not the client's own put/get/retry
 * behavior again -- only the subset those layers' own storage traffic
 * needs (PUT with a generation precondition, GET by generation) is kept.
 */
class FakeGcsStorage {
  readonly calls: RecordedCall[] = [];
  private readonly generations = new Map<string, StoredGeneration>();
  private readonly live = new Map<string, string>();
  private nextGeneration = 1;
  private forcedStatuses: number[] = [];
  private forgedGenerationForNextRead: string | undefined;

  forceTransientFailures(count: number): void {
    for (let i = 0; i < count; i++) this.forcedStatuses.push(503);
  }

  forgeNextReadGeneration(generation: string): void {
    this.forgedGenerationForNextRead = generation;
  }

  readonly fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    this.calls.push({ method: request.method, url, headers: request.headers });

    if (this.forcedStatuses.length > 0) {
      this.forcedStatuses.shift();
      return new Response(null, { status: 503 });
    }

    const objectKey = decodeURIComponent(
      url.pathname.split("/").filter(Boolean).slice(1).join("/"),
    );
    if (request.method === "PUT") {
      const body = new Uint8Array(await request.arrayBuffer());
      return this.handlePut(objectKey, request.headers, body);
    }
    return this.handleGet(objectKey, url);
  }) as typeof fetch;

  private handlePut(
    objectKey: string,
    headers: Headers,
    body: Uint8Array<ArrayBuffer>,
  ): Response {
    const ifGenerationMatch = headers.get("x-goog-if-generation-match");
    const liveGeneration = this.live.get(objectKey);
    if (ifGenerationMatch === "0" && liveGeneration) {
      return new Response(null, { status: 412 });
    }

    const generation = String(this.nextGeneration++);
    const metadata: Record<string, string> = {};
    for (const [name, value] of headers.entries()) {
      if (name.startsWith(METADATA_HEADER_PREFIX)) {
        metadata[name.slice(METADATA_HEADER_PREFIX.length)] = value;
      }
    }
    const updatedAt = new Date();
    this.generations.set(`${objectKey}#${generation}`, {
      body,
      metadata,
      updatedAt,
    });
    this.live.set(objectKey, generation);

    return new Response(null, {
      status: 200,
      headers: {
        "x-goog-generation": generation,
        "x-goog-hash": `crc32c=AAAAAA==,md5=${md5Base64(body)}`,
        "last-modified": updatedAt.toUTCString(),
      },
    });
  }

  private handleGet(objectKey: string, url: URL): Response {
    const requestedGeneration =
      url.searchParams.get("generation") ?? this.live.get(objectKey);
    if (!requestedGeneration) return new Response(null, { status: 404 });
    const entry = this.generations.get(`${objectKey}#${requestedGeneration}`);
    if (!entry) return new Response(null, { status: 404 });

    const metadataHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(entry.metadata)) {
      metadataHeaders[`${METADATA_HEADER_PREFIX}${key}`] = value;
    }

    const reportedGeneration =
      this.forgedGenerationForNextRead ?? requestedGeneration;
    this.forgedGenerationForNextRead = undefined;
    return new Response(entry.body, {
      status: 200,
      headers: {
        "x-goog-generation": reportedGeneration,
        "x-goog-hash": `crc32c=AAAAAA==,md5=${md5Base64(entry.body)}`,
        "last-modified": entry.updatedAt.toUTCString(),
        ...metadataHeaders,
      },
    });
  }
}

function makeGcsClient(storage: FakeGcsStorage) {
  return new GcsObjectStoreClient(
    { bucket: "voice-recording-test", maxAttempts: 2, retryDelayMs: 0 },
    {
      accessTokenSource: { getAccessToken: async () => FIXTURE_METADATA_TOKEN },
      fetchImpl: storage.fetch,
    },
  );
}

const SCOPE: RecordingScope = {
  brandId: "fixture-brand",
  callId: "call-1",
  recordingId: "recording-1",
  legId: "leg-1",
};
const START = "2026-11-28T12:00:00.000Z";
const END = "2026-11-28T12:00:01.000Z";

describe("UV-REC-002: recording-adapter-factory GCS/S3 provider wiring", () => {
  it("returns undefined for both the legacy adapter and the continuation when the provider is unset or disabled", () => {
    for (const env of [
      {},
      { VOICE_RECORDING_OBJECT_STORE_PROVIDER: "disabled" },
    ]) {
      expect(createVoiceRecordingAdapter(env)).toBeUndefined();
      expect(
        createVoiceRecordingContinuation(
          env,
          {} as RecordingContinuationSource,
          {} as RecordingContinuationJournal,
        ),
      ).toBeUndefined();
    }
    expect(s3ClientConstructions.length).toBe(0);
  });

  it("throws a GCS-specific configuration error (not a generic S3 mismatch) when gcs is selected without a bucket -- the bug this task fixes: both factories previously only ever tried the S3 resolver", () => {
    const env = { VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs" };
    expect(() => createVoiceRecordingAdapter(env)).toThrow(
      /VOICE_RECORDING_GCS_BUCKET is required/,
    );
    expect(() =>
      createVoiceRecordingContinuation(
        env,
        {} as RecordingContinuationSource,
        {} as RecordingContinuationJournal,
      ),
    ).toThrow(/VOICE_RECORDING_GCS_BUCKET is required/);
    expect(s3ClientConstructions.length).toBe(0);
  });

  it("still routes to the (mocked) S3 client when s3/s3-compatible is selected, without ever touching the GCS resolver", () => {
    const env = {
      VOICE_RECORDING_OBJECT_STORE_PROVIDER: "s3",
      VOICE_RECORDING_S3_BUCKET: "voice-recordings",
      VOICE_RECORDING_S3_REGION: "us-east-1",
    };
    const adapter = createVoiceRecordingAdapter(env);
    expect(adapter).toBeDefined();
    expect(s3ClientConstructions.length).toBe(1);
    expect(s3ClientConstructions[0]).toMatchObject({
      bucket: "voice-recordings",
      region: "us-east-1",
    });
  });

  it("builds a real, working GcsObjectStoreClient-backed continuation when gcs is selected, authenticated with a devstorage-scoped workload-identity access token minted from the real metadata-server shape -- and never constructs the S3 client", async () => {
    s3ClientConstructions.length = 0;
    const storage = new FakeGcsStorage();
    const metadataRequests: URL[] = [];
    const fetchDouble = vi.fn(
      async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "metadata.google.internal") {
          metadataRequests.push(url);
          expect(request.headers.get("metadata-flavor")).toBe("Google");
          expect(url.searchParams.get("scopes")).toBe(GCS_DEVSTORAGE_SCOPE);
          return new Response(
            JSON.stringify({
              access_token: FIXTURE_METADATA_TOKEN,
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return storage.fetch(input, init);
      },
    );
    vi.stubGlobal("fetch", fetchDouble);
    try {
      const env = {
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
        VOICE_RECORDING_GCS_BUCKET: "voice-recordings-test",
      };
      const authorizedChannels: readonly ("inbound" | "outbound")[] = [
        "inbound",
      ];
      const source: RecordingContinuationSource = {
        subscribe: () => ({ close() {} }),
        ingress: {
          authorize: async () => ({
            source: "recording_fork",
            channels: authorizedChannels,
          }),
        },
        closure: { resolve: async () => null },
      };
      const rows: unknown[] = [];
      const journal: RecordingContinuationJournal = {
        append: async (_id, event) => {
          rows.push(event);
          return event;
        },
        read: async () => rows as never,
      };

      const continuation = createVoiceRecordingContinuation(
        env,
        source,
        journal,
      );
      expect(continuation).toBeDefined();

      const bytes = new TextEncoder().encode("recorded-audio-bytes");
      await continuation!.recordFork("session-fixture", SCOPE, "fixture-fork", {
        ...SCOPE,
        channel: "inbound",
        startMs: 0,
        endMs: 1000,
        utcStart: START,
        utcEnd: END,
        bytes,
      });

      expect(metadataRequests.length).toBeGreaterThan(0);
      const putCall = storage.calls.find((call) => call.method === "PUT");
      expect(putCall?.headers.get("authorization")).toBe(
        `Bearer ${FIXTURE_METADATA_TOKEN}`,
      );
      expect(s3ClientConstructions.length).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("UV-REC-002: GoogleMetadataGcsAccessTokenSource (GCS-scoped workload-identity token minting)", () => {
  it("requests the devstorage.read_write scope from the metadata server with the required header, caches the result, and never falls back silently on failure", async () => {
    const requests: URL[] = [];
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        requests.push(url);
        expect(
          (init?.headers as Record<string, string>)["Metadata-Flavor"],
        ).toBe("Google");
        return new Response(
          JSON.stringify({ access_token: "token-1", expires_in: 3600 }),
          { status: 200 },
        );
      },
    );
    const source = new GoogleMetadataGcsAccessTokenSource({ fetchImpl });

    const first = await source.getAccessToken();
    expect(first).toBe("token-1");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.searchParams.get("scopes")).toBe(GCS_DEVSTORAGE_SCOPE);
    // UV-REC-002 review finding `1334-rec-002-gce-enforced-scope-
    // contract.json`: `scopes` alone is not a downscoping guarantee on a
    // GCE VM -- the documented Compute Engine contract additionally
    // requires `enforce_scopes=true` on the same request.
    expect(requests[0]!.searchParams.get("enforce_scopes")).toBe("true");

    // A still-fresh cached token is reused without a second fetch.
    const second = await source.getAccessToken();
    expect(second).toBe("token-1");
    expect(requests).toHaveLength(1);
  });

  it("fails closed when the metadata server rejects the request, and never returns an empty token", async () => {
    const rejecting = new GoogleMetadataGcsAccessTokenSource({
      fetchImpl: async () => new Response(null, { status: 403 }),
    });
    await expect(rejecting.getAccessToken()).rejects.toThrow(
      /rejected the GCS access token request \(status 403\)/,
    );

    const empty = new GoogleMetadataGcsAccessTokenSource({
      fetchImpl: async () =>
        new Response(JSON.stringify({ access_token: "", expires_in: 10 }), {
          status: 200,
        }),
    });
    await expect(empty.getAccessToken()).rejects.toThrow(
      /empty GCS access token/,
    );
  });
});

describe("UV-REC-002 API finalize work boundary", () => {
  it.each([
    "valid",
    "different authority session",
    "different closure key",
    "different closure scope",
    "different finalized key",
    "different finalized scope",
  ] as const)(
    "validates the API finalization boundary (%s)",
    async (scenario) => {
      const sessionId = "fixture-finalize-session";
      const wrongScope = { ...SCOPE, legId: "fixture-other-leg" };
      const expected = {
        scope: SCOPE,
        recordingId: SCOPE.recordingId,
        manifestRef: {
          objectKey: "fixture-private/manifest",
          objectVersion: "4",
          checksum: "a".repeat(64),
          byteLength: 500,
          durableAt: END,
        },
        coverage: {
          startMs: 0,
          endMs: 1_000,
          channels: ["inbound", "outbound"],
          closedEventId: "fixture-close-1",
          endedAt: END,
        },
        verifiedAt: END,
      };
      const readRecordingContinuation = vi
        .fn()
        .mockResolvedValueOnce([
          {
            kind: "closure",
            eventKey:
              scenario === "different closure key" ? "other-close" : "closure",
            scope: scenario === "different closure scope" ? wrongScope : SCOPE,
            payload: {
              endMs: 1_000,
              closedEventId: "fixture-close-1",
              endedAt: END,
              checkpointRefs: [],
            },
          },
        ])
        .mockResolvedValueOnce([
          {
            kind: "finalized",
            eventKey:
              scenario === "different finalized key"
                ? "other-final"
                : "finalized",
            scope:
              scenario === "different finalized scope" ? wrongScope : SCOPE,
            payload: expected,
          },
        ]);
      const repository = {
        resolveRecordingContinuationScope: async () => SCOPE,
        readRecordingContinuation,
      } as unknown as VoiceBookingRepository;
      const authority = {
        resolve: vi.fn(async () => ({
          sessionId:
            scenario === "different authority session"
              ? "fixture-other-session"
              : sessionId,
          callAuthorityToken: "test-finalize-token",
        })),
      };
      const fetchImpl = vi.fn(async () => Response.json(expected));
      const adapter = new FirstPartyVoiceMediaRecordingAdapter(
        repository,
        authority,
        {
          baseUrl: "https://recording-worker.example.invalid",
          internalKey: "test-internal-key",
          fetchImpl,
        },
      );
      const finalization = adapter.finalizeRecording({
        voiceSessionId: sessionId,
        scope: SCOPE,
      });
      if (scenario === "valid") {
        await expect(finalization).resolves.toEqual(expected);
        expect(fetchImpl).toHaveBeenCalledWith(
          new URL(
            "https://recording-worker.example.invalid/recording/finalize",
          ),
          expect.objectContaining({
            redirect: "error",
            body: JSON.stringify({
              sessionId,
              callAuthorityToken: "test-finalize-token",
            }),
          }),
        );
        expect(readRecordingContinuation).toHaveBeenCalledTimes(2);
      } else if (scenario === "different authority session") {
        await expect(finalization).rejects.toThrow(
          "voice_recording_finalize_session_mismatch",
        );
        expect(fetchImpl).not.toHaveBeenCalled();
      } else if (
        scenario === "different closure key" ||
        scenario === "different closure scope"
      ) {
        await expect(finalization).rejects.toThrow(
          "voice_recording_closure_unavailable",
        );
        expect(authority.resolve).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
      } else {
        await expect(finalization).rejects.toThrow(
          "voice_recording_final_manifest_not_journaled",
        );
      }
    },
  );
});

describe("UV-REC-002: RecordingContinuation fork/checkpoint/closure/finalize over a real GcsObjectStoreClient", () => {
  function makeHarness(session = "session-fixture", gateway?: EventEmitter) {
    const storage = new FakeGcsStorage();
    const client = makeGcsClient(storage);
    const store = new ObjectStoreRecorderObjectStore(client);
    const rows: unknown[] = [];
    const journal: RecordingContinuationJournal = {
      read: async () => structuredClone(rows) as never,
      append: async (_id, event) => {
        const existing = (rows as { eventKey: string }[]).find(
          (item) => item.eventKey === (event as { eventKey: string }).eventKey,
        );
        if (existing) {
          expect(existing).toEqual(event);
          return structuredClone(existing) as never;
        }
        rows.push(structuredClone(event));
        return structuredClone(event) as never;
      },
    };
    let authorizedChannels: ("inbound" | "outbound")[] = ["inbound"];
    let closureCredential: string | undefined;
    const source: RecordingContinuationSource = {
      subscribe: () => ({ close() {} }),
      ingress: {
        authorize: async (credential, claimed) => {
          expect(credential).toBe("fixture-fork");
          expect(claimed).toEqual(SCOPE);
          return { source: "recording_fork", channels: authorizedChannels };
        },
      },
      closure: {
        resolve: async (credential, claimed) => {
          expect(claimed).toEqual(SCOPE);
          return credential === closureCredential
            ? {
                endMs: 1000,
                endedAt: END,
                closedEventId: "fixture-close-1",
                checkpointRefs: [],
              }
            : null;
        },
      },
    };
    const pbxSource = gateway
      ? createPbxRecordingContinuationSource(gateway, journal)
      : undefined;
    const continuation = new RecordingContinuation(
      store,
      journal,
      pbxSource ?? source,
    );
    const fork = (
      channel: "inbound" | "outbound",
      sample: number,
      legId: string = SCOPE.legId,
      startMs = 0,
      utcSkewMs = 0,
    ) =>
      continuation.recordFork(session, SCOPE, "fixture-fork", {
        ...SCOPE,
        legId,
        channel,
        startMs,
        endMs: startMs + 1_000,
        utcStart: new Date(
          Date.parse(START) + startMs + utcSkewMs,
        ).toISOString(),
        utcEnd: new Date(Date.parse(END) + startMs + utcSkewMs).toISOString(),
        bytes: Uint8Array.of(sample, sample + 1, sample + 2, sample + 3),
      });
    const closeWith = (credential: string) =>
      continuation.recordClosure(session, SCOPE, credential);
    const writes = () =>
      storage.calls.filter((call) => call.method === "PUT").length;
    const count = (kind: string) =>
      (rows as { kind: string }[]).filter((event) => event.kind === kind)
        .length;
    return {
      storage,
      journal,
      continuation,
      session,
      fork,
      closeWith,
      writes,
      count,
      pbxSource,
      setAuthorizedChannels: (channels: ("inbound" | "outbound")[]) => {
        authorizedChannels = channels;
      },
      setClosureCredential: (credential: string | undefined) => {
        closureCredential = credential;
      },
    };
  }

  it.each([
    { scenario: "aligned", startMs: 0, utcSkewMs: 0 },
    { scenario: "late outbound", startMs: 550, utcSkewMs: 0 },
    { scenario: "false common origin", startMs: 0, utcSkewMs: 550 },
  ])(
    "requires both tracks to cover the same booking window ($scenario)",
    async ({ scenario, startMs, utcSkewMs }) => {
      const sessionId = "22222222-2222-4222-8222-222222222222";
      const h = makeHarness(sessionId);
      h.setAuthorizedChannels(["inbound", "outbound"]);
      const admission = {
        admissionId: "fixture-admission",
        principalId: "fixture-principal",
        epoch: 1,
      };
      await h.continuation.recordAdmission(
        sessionId,
        SCOPE,
        admission,
        "admission",
      );
      await h.continuation.recordAdmission(
        sessionId,
        SCOPE,
        admission,
        "attachment",
      );
      await h.fork("inbound", 1);

      const binding: ConfirmationBinding = {
        scope: SCOPE,
        snapshotHash: "a".repeat(64),
        readbackPlaybackId: "pbx-booking-readback",
        mediaEpoch: 4,
      };
      const providerWindow = (startMs: number, endMs: number) => ({
        startMs,
        endMs,
        timingSource: "provider" as const,
        timingPrecision: "exact" as const,
      });
      const receipt: RecordedConfirmationReceipt = {
        ...binding,
        disclosure: providerWindow(0, 100),
        corrections: [providerWindow(110, 140)],
        readback: {
          ...providerWindow(150, 500),
          completedEventId: "fixture-played",
          outcome: "completed",
          completionSource: "provider_playback",
          sequence: 10,
        },
        confirmation: {
          method: "dtmf",
          eventId: "fixture-authoritative-answer",
          readbackPlaybackId: binding.readbackPlaybackId,
          snapshotHash: binding.snapshotHash,
          mediaEpoch: binding.mediaEpoch,
          sequence: 11,
          digit: "1",
          expectedDigit: "1",
          timingSource: "provider",
          timingPrecision: "event_order",
        },
      };
      let trusted = false;
      let rejectPublication = false;
      let rejectConfirmation = false;
      const confirmationId = "33333333-3333-4333-8333-333333333333";
      const checkpointId = "44444444-4444-4444-8444-444444444444";
      const confirmations: string[] = [];
      const resolve = vi.fn(async () => (trusted ? receipt : null));
      const published: RecordingManifestRef[] = [];
      const api = new VoiceApiClient(
        {
          baseUrl: "https://fixture-api.invalid",
          fetchImpl: async (input, init) => {
            const request = new Request(input, init);
            if (request.url.endsWith("/pbx-booking-confirmations")) {
              expect(request.headers.get("authorization")).toBe(
                "Bearer fixture-workload",
              );
              expect(request.headers.get("x-drts-voice-capability")).toBe(
                "Bearer fixture-capability",
              );
              expect(await request.json()).toEqual({
                confirmationId,
                checkpointId,
              });
              expect(h.count("checkpoint")).toBe(1);
              confirmations.push(checkpointId);
              if (rejectConfirmation) {
                return Response.json(
                  { error: { code: "VOICE_CONFIRMATION_REQUIRED" } },
                  { status: 409 },
                );
              }
              return Response.json({ data: { confirmationId, checkpointId } });
            }
            expect(request.url).toBe(
              `https://fixture-api.invalid/callcenter/voice/sessions/${sessionId}/recording-checkpoints`,
            );
            expect(request.headers.get("authorization")).toBe(
              "Bearer fixture-capability",
            );
            const body = await request.json();
            expect(body.recordingId).toBe(SCOPE.recordingId);
            expect(body.manifestVersion).toBe(1);
            const verified = await callWorker("read", {
              binding,
              manifest: body.manifest,
            });
            expect(verified.status).toBe(200);
            expect(verified.body.confirmationReceipt).toEqual(receipt);
            if (rejectPublication) {
              return Response.json(
                { error: { code: "VOICE_RECORDING_NOT_DURABLE" } },
                { status: 409 },
              );
            }
            await h.continuation.recordCheckpoint(
              sessionId,
              SCOPE,
              body.manifest,
            );
            published.push(body.manifest);
            return Response.json({ data: { checkpointId } });
          },
        },
        { getToken: async () => "fixture-workload" },
      );
      const { MediaWorkerServer } = await vi.importActual<
        typeof import("../../../apps/voice-media-worker/src/server/media-worker-server")
      >("../../../apps/voice-media-worker/src/server/media-worker-server");
      const server = new MediaWorkerServer({
        internalKey: "fixture-worker-key",
        recordingContinuation: h.continuation,
        recordingConfirmationLedger: { resolve },
        recordingCheckpointPublisher: api,
      });
      const clientBody = {
        binding,
        voiceSessionId: sessionId,
        manifestVersion: 1,
        throughMs: 700,
      };
      function callWorker(
        route: "read" | "seal",
        body: object = clientBody,
        key = "fixture-worker-key",
      ): Promise<{ status: number; body: Record<string, unknown> }> {
        const request = Object.assign(Readable.from([JSON.stringify(body)]), {
          method: "POST",
          url: `/recording/checkpoints/${route}`,
          headers: {
            "x-drts-internal-key": key,
            authorization: "Bearer fixture-capability",
          },
        });
        return new Promise((done) => {
          const response = {
            statusCode: 0,
            setHeader() {},
            end(payload: string) {
              done({ status: response.statusCode, body: JSON.parse(payload) });
            },
          };
          server.httpServer.emit("request", request, response);
        });
      }

      const denied = await callWorker("seal", clientBody, "wrong-key");
      expect(denied.status).toBe(401);
      expect(resolve).not.toHaveBeenCalled();
      expect(
        (await callWorker("seal", { ...clientBody, confirmationId })).status,
      ).toBe(409);
      trusted = true;
      expect((await callWorker("seal")).status).toBe(409);
      expect(published).toEqual([]);
      expect(h.count("checkpoint")).toBe(0);

      await h.fork("outbound", 9, SCOPE.legId, startMs, utcSkewMs);
      if (scenario !== "aligned") {
        expect((await callWorker("seal")).status).toBe(409);
        expect(published).toEqual([]);
        expect(h.count("segment")).toBe(2);
        expect(h.count("checkpoint")).toBe(0);
        return;
      }
      h.storage.forgeNextReadGeneration("incorrect-segment-generation");
      expect((await callWorker("seal")).status).toBe(409);
      expect(
        (await callWorker("seal", { ...clientBody, throughMs: 450 })).status,
      ).toBe(409);
      expect(published).toEqual([]);
      expect(h.count("checkpoint")).toBe(0);

      rejectPublication = true;
      expect(
        (await callWorker("seal", { ...clientBody, confirmationId })).status,
      ).toBe(409);
      expect(h.count("checkpoint")).toBe(0);
      expect(confirmations).toEqual([]);
      rejectPublication = false;
      server.admitSession("existing-media");
      const draining = server.drain(1_000);
      try {
        const created = await callWorker("seal");
        expect(created.status).toBe(200);
        expect(created.body.checkpointId).toBe(checkpointId);
        expect(created.body.confirmationId).toBeUndefined();
        expect(created.body.manifest).toEqual(published[0]);
        expect(published[0]?.objectVersion).toMatch(/^[0-9]+$/);
        expect(published[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
        expect(h.count("checkpoint")).toBe(1);
        expect(h.count("closure")).toBe(0);
        expect(await callWorker("seal")).toEqual(created);
        expect(published[1]).toEqual(published[0]);
        expect(h.count("checkpoint")).toBe(1);
        rejectConfirmation = true;
        expect(
          (await callWorker("seal", { ...clientBody, confirmationId })).status,
        ).toBe(409);
        rejectConfirmation = false;
        const confirmed = await callWorker("seal", {
          ...clientBody,
          confirmationId,
        });
        expect(confirmed).toEqual({
          status: 200,
          body: { ...created.body, confirmationId },
        });
        expect(confirmations).toEqual([checkpointId, checkpointId]);
        expect(
          published.every(
            (manifest) =>
              manifest.objectVersion === published[0]?.objectVersion,
          ),
        ).toBe(true);
      } finally {
        server.closeSession("existing-media");
        await draining;
      }
      expect((await callWorker("seal")).status).toBe(503);
    },
  );

  it("only completes already-authorized recordings during graceful drain", async () => {
    const sessionId = "22222222-2222-4222-8222-222222222222";
    const h = makeHarness(sessionId);
    const admission = {
      admissionId: "fixture-admission",
      principalId: "fixture-principal",
      epoch: 1,
    };
    await h.continuation.recordAdmission(
      sessionId,
      SCOPE,
      admission,
      "admission",
    );
    await h.continuation.recordAdmission(
      sessionId,
      SCOPE,
      admission,
      "attachment",
    );
    h.setAuthorizedChannels(["inbound", "outbound"]);
    await h.fork("inbound", 1);
    await h.fork("outbound", 9);
    h.setClosureCredential("fixture-closure");
    await h.closeWith("fixture-closure");

    const { MediaWorkerServer } = await vi.importActual<
      typeof import("../../../apps/voice-media-worker/src/server/media-worker-server")
    >("../../../apps/voice-media-worker/src/server/media-worker-server");
    const verifySessionAuthority = vi.fn(async (token: string) => ({
      sessionId: token === "wrong-session" ? "unrelated-call" : sessionId,
      scope: SCOPE,
      principalId: admission.principalId,
      epoch: token === "stale" ? admission.epoch - 1 : admission.epoch,
    }));
    const server = new MediaWorkerServer({
      internalKey: "fixture-worker-key",
      recordingContinuation: h.continuation,
      callAuthorityVerifier: { verifySessionAuthority },
    });
    function finalize(callAuthorityToken: string, key = "fixture-worker-key") {
      const request = Object.assign(
        Readable.from([JSON.stringify({ sessionId, callAuthorityToken })]),
        {
          method: "POST",
          url: "/recording/finalize",
          headers: { "x-drts-internal-key": key },
        },
      );
      return new Promise<{ status: number; body: Record<string, unknown> }>(
        (done) => {
          const response = {
            statusCode: 0,
            setHeader() {},
            end(payload: string) {
              done({ status: response.statusCode, body: JSON.parse(payload) });
            },
          };
          server.httpServer.emit("request", request, response);
        },
      );
    }

    server.admitSession("existing-media");
    const draining = server.drain(1_000);
    try {
      expect(server.draining).toBe(true);
      expect(() => server.admitSession("new-media")).toThrow(
        /MEDIA_WORKER_DRAINING/,
      );
      expect((await finalize("authorized", "wrong-key")).status).toBe(401);
      expect(verifySessionAuthority).not.toHaveBeenCalled();
      expect((await finalize("wrong-session")).status).toBe(403);
      expect((await finalize("stale")).status).toBe(403);
      const first = await finalize("authorized");
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ status: "sealed" });
      expect(await finalize("authorized")).toEqual(first);
      expect(h.count("finalized")).toBe(1);
    } finally {
      server.closeSession("existing-media");
      await draining;
    }
    expect((await finalize("authorized")).status).toBe(503);
  });

  it("commits the booking checkpoint and closure index atomically, including retries and publication conflicts", async () => {
    const voiceSessionId = "22222222-2222-4222-8222-222222222222";
    const binding = {
      scope: SCOPE,
      snapshotHash: "b".repeat(64),
      readbackPlaybackId: "fixture-playback",
      mediaEpoch: 3,
    };
    const ref: RecordingManifestRef = {
      objectKey: "fixture-checkpoint-path",
      objectVersion: "44",
      checksum: "c".repeat(64),
      byteLength: 300,
      durableAt: END,
    };
    const request = {
      callId: SCOPE.callId,
      recordingId: SCOPE.recordingId,
      manifestVersion: 1,
      manifest: ref,
    };
    const context = { voiceSessionId, sessionVersion: 7 };
    const admission = {
      admissionId: "fixture-admission",
      principalId: "fixture-worker",
      epoch: 1,
    };
    const opening = [
      {
        kind: "admission",
        eventKey: "admission:1",
        scope: SCOPE,
        payload: admission,
      },
      {
        kind: "attachment",
        eventKey: "attachment:1",
        scope: SCOPE,
        payload: admission,
      },
    ] as const;
    type TransactionState = {
      canonical: Record<string, unknown>[];
      index: unknown[];
    };
    let committed: TransactionState = { canonical: [], index: [] };
    let pending: TransactionState | undefined;
    let failIndex = true;
    let transactionSessionVersion = 7;
    const trace: string[] = [];
    const rows = (values: unknown[]) => ({
      rows: values,
      rowCount: values.length,
    });
    const tx = {
      async query(sql: string, values: readonly unknown[] = []) {
        const statement = sql.trim();
        trace.push(statement.split(/\s+/).slice(0, 3).join(" "));
        if (statement === "BEGIN") {
          pending = structuredClone(committed);
          return rows([]);
        }
        if (statement === "COMMIT" || statement === "ROLLBACK") {
          if (statement === "COMMIT") committed = pending!;
          pending = undefined;
          return rows([]);
        }
        expect(pending).toBeDefined();
        if (statement.startsWith("SELECT voice_session_id FROM voice.session"))
          return rows([{}]);
        if (statement.startsWith("INSERT INTO voice.recording_checkpoint")) {
          const [
            callId,
            recordingId,
            manifestVersion,
            manifest,
            manifestHash,
            coverage,
            policyVersion,
          ] = values;
          if (
            pending!.canonical.some(
              (row) => row.manifest_version === manifestVersion,
            )
          )
            return rows([]);
          const row = {
            checkpoint_id: "fixture-checkpoint-id",
            call_id: callId,
            recording_id: recordingId,
            manifest_version: manifestVersion,
            manifest: JSON.parse(String(manifest)),
            manifest_hash: manifestHash,
            coverage: JSON.parse(String(coverage)),
            policy_version: policyVersion,
            verified_at: END,
          };
          pending!.canonical.push(row);
          return rows([row]);
        }
        if (statement.startsWith("SELECT * FROM voice.recording_checkpoint")) {
          return rows(
            pending!.canonical.filter(
              (row) =>
                row.manifest_version === values[2] &&
                row.manifest_hash === values[4],
            ),
          );
        }
        if (
          statement.startsWith("INSERT INTO voice.recording_continuation_event")
        ) {
          if (failIndex) throw new Error("fixture index unavailable");
          const event = JSON.parse(String(values[5]));
          if (
            pending!.index.some(
              (entry) =>
                (entry as { eventKey: string }).eventKey === event.eventKey,
            )
          )
            return rows([]);
          pending!.index.push(event);
          return rows([{ payload: event }]);
        }
        if (
          statement.startsWith(
            "SELECT payload FROM voice.recording_continuation_event",
          )
        ) {
          return rows(
            pending!.index
              .filter(
                (entry) =>
                  (entry as { eventKey: string }).eventKey === values[2],
              )
              .map((payload) => ({ payload })),
          );
        }
        throw new Error("Unexpected checkpoint SQL in fixture");
      },
      release() {},
    };
    const repository = new VoiceBookingRepository({
      isEnabled: () => true,
      connect: async () => tx,
    } as never);
    const readSession = vi
      .spyOn(repository, "findSessionById")
      .mockImplementation(
        async () =>
          ({
            voiceSessionId,
            callId: SCOPE.callId,
            resourceScopeId: "scope",
            sessionVersion: transactionSessionVersion,
          }) as never,
      );
    vi.spyOn(repository, "findResourceScopeById").mockResolvedValue({
      brandId: SCOPE.brandId,
    } as never);
    vi.spyOn(repository, "readRecordingContinuation").mockImplementation(
      async () => [...opening, ...pending!.index] as never,
    );
    const evidence = new VoiceEvidenceService(
      new VoiceCheckpointRepository(),
      repository,
      {
        resolve: async () => ({
          binding,
          policyVersion: "fixture-policy",
          voiceSessionId,
        }),
      },
      {
        readTrusted: async () => ({
          startMs: 0,
          endMs: 500,
          confirmationReceipt: { readback: "fixture" },
        }),
      },
    );
    const publish = (manifest = ref) =>
      evidence.checkpoint(
        "fixture-capability",
        { ...request, manifest },
        context,
      );

    await expect(publish()).rejects.toThrow("cannot join the closure index");
    expect(committed).toEqual({ canonical: [], index: [] });
    expect(trace).toContain("ROLLBACK");
    expect(readSession.mock.calls[0]).toEqual([voiceSessionId, tx, true]);
    failIndex = false;

    const created = await publish();
    expect(committed.canonical).toHaveLength(1);
    expect(committed.index).toMatchObject([
      { kind: "checkpoint", scope: SCOPE, payload: ref },
    ]);
    expect(await publish()).toEqual(created);
    await expect(
      publish({ ...ref, objectVersion: "45", checksum: "d".repeat(64) }),
    ).rejects.toThrow("Checkpoint version conflict");
    transactionSessionVersion += 1;
    await expect(publish()).rejects.toThrow("session changed");
    expect(committed.canonical).toHaveLength(1);
    expect(committed.index).toHaveLength(1);
  });

  it("rejects a fork for an unauthorized channel or a mismatched leg without any storage call, and rejects closure until both directions are covered", async () => {
    const h = makeHarness();
    const inbound = await h.fork("inbound", 1);
    const callsBeforeRejected = h.storage.calls.length;

    await expect(h.fork("outbound", 9)).rejects.toThrow(
      /No authorized recording fork for channel/,
    );
    await expect(h.fork("inbound", 1, "different-leg")).rejects.toThrow(
      /Recording fork scope mismatch/,
    );
    expect(h.storage.calls.length).toBe(callsBeforeRejected);
    expect(h.count("segment")).toBe(1);

    h.setClosureCredential("fixture-verified-close");
    await expect(h.closeWith("fixture-verified-close")).rejects.toThrow(
      /Missing (inbound|outbound) recording coverage/,
    );
    expect(h.count("closure")).toBe(0);
    expect(inbound.channel).toBe("inbound");
  });

  it("rejects a replayed fork once the channel's own recording-fork authorization has since been revoked, again without any storage call", async () => {
    const h = makeHarness();
    h.setAuthorizedChannels(["inbound", "outbound"]);
    const inbound = await h.fork("inbound", 1);
    const outbound = await h.fork("outbound", 9);
    expect(inbound.objectVersion).not.toBe(outbound.objectVersion);
    expect(inbound.checksum).not.toBe(outbound.checksum);

    const callsBeforeRevokedReplay = h.storage.calls.length;
    h.setAuthorizedChannels(["inbound"]);
    await expect(h.fork("outbound", 9)).rejects.toThrow(
      /No authorized recording fork for channel/,
    );
    expect(h.storage.calls.length).toBe(callsBeforeRevokedReplay);
    expect(h.count("segment")).toBe(2);
  });

  it("fails closed on a storage outage while verifying closure coverage, leaving no closure or finalized event, and never trusts a transport-only/untrusted close credential", async () => {
    const h = makeHarness();
    h.setAuthorizedChannels(["inbound", "outbound"]);
    await h.fork("inbound", 1);
    await h.fork("outbound", 9);
    h.setClosureCredential("fixture-verified-close");

    const firstOutageCall = h.storage.calls.length;
    h.storage.forceTransientFailures(2);
    await expect(h.closeWith("fixture-verified-close")).rejects.toThrow(
      /Recording object unreadable/,
    );
    const outageCalls = h.storage.calls.slice(firstOutageCall);
    expect(outageCalls.map((call) => call.method)).toEqual(["GET", "GET"]);
    expect(h.count("closure")).toBe(0);
    expect(h.count("finalized")).toBe(0);

    // Models this worker's own PBX-gateway-level signals (`media.closed`,
    // or an outbound frame merely having reached the wire via `sendAudio`'s
    // own completion callback -- see `../../../apps/voice-media-worker/src/
    // pbx/pbx-gateway.ts`) as an arbitrary, untrusted credential: neither
    // is ever the trusted call-authority closure credential this worker's
    // own `pbx-call-authority-verifier.ts` would mint, so neither can ever
    // satisfy `closure.resolve` above.
    await expect(
      h.closeWith("pbx-media-closed-or-outbound-sent-signal"),
    ).rejects.toThrow(/closure unavailable/i);
    expect(h.count("closure")).toBe(0);
  });

  it("closes both tracks after a committed segment loses its append reply, without a second PBX event", async () => {
    const gateway = new EventEmitter();
    const h = makeHarness("pbx-lost-segment-reply", gateway);
    const append = h.journal.append.bind(h.journal);
    let lostReplies = 0;
    vi.spyOn(h.journal, "append").mockImplementation(async (id, event) => {
      const saved = await append(id, event);
      if (event.kind === "segment" && event.payload.channel === "outbound") {
        lostReplies++;
        throw new Error("segment append response lost");
      }
      return saved;
    });
    const sessionId = h.session;
    const recorder = h.continuation.attach(sessionId, SCOPE);
    try {
      for (const [channel, sample] of [
        ["in", 3],
        ["out", 7],
      ] as const) {
        gateway.emit("call.recording_segment_ready", {
          sessionId,
          channel,
          bytes: new Uint8Array(16_000).fill(sample),
          durationMs: 1_000,
          recordingStartedAt: START,
          name: `terminal-${channel}`,
          pairedCaptureId: "fixture-terminal",
        });
      }
      gateway.emit("call.ended", { channelId: "fixture-carrier", sessionId });
      gateway.emit("call.recording_call_ended", { sessionId, endedAt: END });
      await vi.waitFor(() => expect(h.count("closure")).toBe(1));
      expect(lostReplies).toBe(1);
      expect(h.count("segment")).toBe(2);
      expect(h.writes()).toBe(2);
      await expect(
        h.continuation.finalize(sessionId, SCOPE),
      ).resolves.toMatchObject({
        coverage: { endMs: 1_000, channels: ["inbound", "outbound"] },
      });
    } finally {
      recorder.close();
    }
  });

  it.each(["absent", "other generation", "wrong ACK key"] as const)(
    "does not acknowledge a segment without the exact journal event (%s)",
    async (scenario) => {
      const h = makeHarness();
      const append = h.journal.append.bind(h.journal);
      vi.spyOn(h.journal, "append").mockImplementation(async (id, event) => {
        if (event.kind !== "segment") throw new Error("unexpected event kind");
        if (scenario === "wrong ACK key")
          return { ...event, eventKey: "different-key" };
        if (scenario === "other generation") {
          await append(id, {
            ...event,
            payload: { ...event.payload, objectVersion: "other" },
          });
        }
        throw new Error("segment append response lost");
      });
      await expect(h.fork("inbound", 7)).rejects.toThrow();
      expect(h.count("closure")).toBe(0);
    },
  );

  it("seals after GCS recovers from a failed read at hangup without a second PBX event", async () => {
    const gateway = new EventEmitter();
    const h = makeHarness("pbx-closure-retry", gateway);
    const sessionId = h.session;
    const recorder = h.continuation.attach(sessionId, SCOPE);
    try {
      for (const [channel, sample] of [
        ["in", 7],
        ["out", 9],
      ] as const) {
        gateway.emit("call.recording_segment_ready", {
          sessionId,
          channel,
          bytes: new Uint8Array(16_000).fill(sample),
          durationMs: 1_000,
          recordingStartedAt: START,
          name: `terminal-${channel}`,
          pairedCaptureId: "fixture-terminal",
        });
      }
      await vi.waitFor(() => expect(h.count("segment")).toBe(2));
      const callsBeforeClose = h.storage.calls.length;
      h.storage.forceTransientFailures(2);
      gateway.emit("call.ended", { channelId: "fixture-carrier", sessionId });
      gateway.emit("call.recording_call_ended", { sessionId, endedAt: END });

      await vi.waitFor(() =>
        expect(h.storage.calls.length).toBeGreaterThanOrEqual(
          callsBeforeClose + 2,
        ),
      );
      expect(h.count("closure")).toBe(0);
      expect(h.pbxSource?.hasPendingPersistence).toBe(true);
      await vi.waitFor(() => expect(h.count("closure")).toBe(1), {
        timeout: 2_000,
      });
      await vi.waitFor(() =>
        expect(h.pbxSource?.hasPendingPersistence).toBe(false),
      );
      await expect(
        h.continuation.finalize(sessionId, SCOPE),
      ).resolves.toMatchObject({
        coverage: { endMs: 1_000, channels: ["inbound", "outbound"] },
      });
      expect(h.count("closure")).toBe(1);
    } finally {
      recorder.close();
    }
  });

  it.each([
    ["inbound", false],
    ["outbound", false],
    ["inbound", true],
    ["outbound", true],
  ] as const)(
    "rejects a new %s fork before writing after closure (finalized=%s)",
    async (channel, finalized) => {
      const h = makeHarness();
      h.setAuthorizedChannels(["inbound", "outbound"]);
      const initial = await h.fork("inbound", 1);
      await h.fork("outbound", 9);
      h.setClosureCredential("fixture-verified-close");
      await h.closeWith("fixture-verified-close");
      if (finalized) await h.continuation.finalize(h.session, SCOPE);
      const writes = h.writes();
      expect(writes).toBe(finalized ? 3 : 2);
      const history = await h.journal.read(h.session, SCOPE);
      const calls = h.storage.calls.length;
      await expect(h.fork(channel, 7, SCOPE.legId, 1000)).rejects.toThrow(
        "voice_recording_closed_history_immutable",
      );
      expect(h.storage.calls).toHaveLength(calls);
      expect(await h.journal.read(h.session, SCOPE)).toEqual(history);
      await expect(h.fork("inbound", 1)).resolves.toEqual(initial);
      await expect(h.fork("inbound", 8)).rejects.toThrow(
        "Recording segment payload conflict",
      );
      h.setAuthorizedChannels(["outbound"]);
      await expect(h.fork("inbound", 1)).rejects.toThrow(
        "No authorized recording fork for channel",
      );
      h.setAuthorizedChannels(["inbound", "outbound"]);
      h.storage.forgeNextReadGeneration("fixture-invalid-generation");
      await expect(h.fork("inbound", 1)).rejects.toThrow();
      expect(h.writes()).toBe(writes);
      expect(h.count("segment")).toBe(2);
      expect(await h.journal.read(h.session, SCOPE)).toEqual(history);
    },
  );

  it("seals the trusted close once both directions are covered, finalizes with a versioned manifest ref and sha256 checksum, never rewrites on finalize replay, and rejects a substituted readback generation", async () => {
    const h = makeHarness();
    h.setAuthorizedChannels(["inbound", "outbound"]);
    await h.fork("inbound", 1);
    await h.fork("outbound", 9);
    h.setClosureCredential("fixture-verified-close");

    await h.closeWith("fixture-verified-close");
    expect(h.count("closure")).toBe(1);

    const final = await h.continuation.finalize(h.session, SCOPE);
    expect(final.manifestRef.objectVersion).toMatch(/^[0-9]+$/);
    expect(final.manifestRef.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(final.coverage.endMs).toBe(1000);
    expect(final.coverage.channels).toEqual(["inbound", "outbound"]);

    const writesAfterFinalization = h.writes();
    await expect(h.continuation.finalize(h.session, SCOPE)).resolves.toEqual(
      final,
    );
    expect(h.writes()).toBe(writesAfterFinalization);

    h.storage.forgeNextReadGeneration("fixture-invalid-generation");
    await expect(h.continuation.finalize(h.session, SCOPE)).rejects.toThrow();
    expect(h.writes()).toBe(writesAfterFinalization);
    expect(h.count("finalized")).toBe(1);
  });

  it.each([
    "different ACK",
    "different coverage",
    "matching concurrent",
  ] as const)(
    "validates the final journal acknowledgement and recovery (%s)",
    async (scenario) => {
      const h = makeHarness();
      h.setAuthorizedChannels(["inbound", "outbound"]);
      await h.fork("inbound", 1);
      await h.fork("outbound", 9);
      h.setClosureCredential("fixture-verified-close");
      await h.closeWith("fixture-verified-close");
      const append = h.journal.append.bind(h.journal);
      const verifiedAt = "2026-12-02T12:00:00.000Z";
      vi.spyOn(h.journal, "append").mockImplementation(async (id, event) => {
        if (event.kind !== "finalized") return append(id, event);
        if (scenario === "different ACK")
          return { ...event, eventKey: "other-finalized" };
        const payload =
          scenario === "different coverage"
            ? {
                ...event.payload,
                coverage: {
                  ...event.payload.coverage,
                  closedEventId: "other-close",
                },
              }
            : { ...event.payload, verifiedAt };
        await append(id, { ...event, payload });
        throw new Error("final journal append response lost");
      });
      const final = h.continuation.finalize(h.session, SCOPE);
      if (scenario === "matching concurrent") {
        await expect(final).resolves.toMatchObject({
          verifiedAt,
          coverage: { closedEventId: "fixture-close-1" },
        });
        expect(h.count("finalized")).toBe(1);
      } else {
        await expect(final).rejects.toThrow(
          scenario === "different ACK"
            ? "Recording journal acknowledgement mismatch"
            : "Durable recording finalization does not match closure",
        );
      }
    },
  );

  it("validates final journal replay against the closure inside the immutable manifest", async () => {
    const h = makeHarness();
    h.setAuthorizedChannels(["inbound", "outbound"]);
    const segments = [await h.fork("inbound", 1), await h.fork("outbound", 9)];
    h.setClosureCredential("fixture-verified-close");
    await h.closeWith("fixture-verified-close");
    await h.continuation.finalize(h.session, SCOPE);
    const manifestRef = await new ImmutableRecordingManifests(
      new ObjectStoreRecorderObjectStore(makeGcsClient(h.storage)),
    ).seal({
      schemaVersion: 1,
      scope: SCOPE,
      segments,
      startMs: 0,
      endMs: 1_000,
      finalization: {
        closedEventId: "other-close",
        endedAt: END,
        checkpointRefs: [],
      },
    });
    const history = await h.journal.read(h.session, SCOPE);
    vi.spyOn(h.journal, "read").mockResolvedValue(
      history.map((event) =>
        event.kind === "finalized"
          ? { ...event, payload: { ...event.payload, manifestRef } }
          : event,
      ),
    );
    const writes = h.writes();
    await expect(h.continuation.finalize(h.session, SCOPE)).rejects.toThrow(
      "Durable recording finalization does not match closure",
    );
    expect(h.writes()).toBe(writes);
  });

  it.each(["durable", "absent", "different close", "wrong ACK key"] as const)(
    "requires the exact journal event after a closure append incident (%s)",
    async (incident) => {
      const h = makeHarness();
      h.setAuthorizedChannels(["inbound", "outbound"]);
      await h.fork("inbound", 1);
      await h.fork("outbound", 9);
      h.setClosureCredential("fixture-verified-close");
      const append = h.journal.append.bind(h.journal);
      const appendSpy = vi
        .spyOn(h.journal, "append")
        .mockImplementation(async (id, event) => {
          if (event.kind !== "closure") return append(id, event);
          if (incident === "wrong ACK key")
            return { ...event, eventKey: "other-close" };
          if (incident === "durable") await append(id, event);
          if (incident === "different close") {
            await append(id, {
              ...event,
              payload: { ...event.payload, closedEventId: "other-close" },
            });
          }
          throw new Error("closure append response lost");
        });

      const writes = h.writes();
      const closing = h.closeWith("fixture-verified-close");
      if (incident === "durable") {
        await expect(closing).resolves.toBeUndefined();
        expect(h.count("closure")).toBe(1);
      } else {
        await expect(closing).rejects.toThrow(
          incident === "wrong ACK key"
            ? "Recording journal acknowledgement mismatch"
            : "closure append response lost",
        );
      }
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(h.writes()).toBe(writes);
    },
  );

  it.each([
    "published before closure",
    "checkpoint reply lost",
    "published during closure",
    "closure retry reply lost",
    "closure identity changed",
  ])(
    "joins the trusted closure to its API-recorded checkpoint index (%s)",
    async (scenario) => {
      const storage = new FakeGcsStorage();
      const client = makeGcsClient(storage);
      const store = new ObjectStoreRecorderObjectStore(client);
      const rows: unknown[] = [];
      let publishConcurrentCheckpoint: (() => Promise<void>) | undefined;
      const journal: RecordingContinuationJournal = {
        read: async () => structuredClone(rows) as never,
        append: async (_id, event) => {
          if (event.kind === "closure" && publishConcurrentCheckpoint) {
            const publish = publishConcurrentCheckpoint;
            publishConcurrentCheckpoint = undefined;
            await publish();
            throw new Error("voice_recording_closure_checkpoint_index_changed");
          }
          rows.push(structuredClone(event));
          if (
            (scenario === "checkpoint reply lost" &&
              event.kind === "checkpoint") ||
            (scenario === "closure retry reply lost" &&
              event.kind === "closure")
          )
            throw new Error("journal append response lost");
          return structuredClone(event) as never;
        },
      };
      let closureCheckpointRefs: readonly RecordingManifestRef[] = [];
      let closedEventId = "fixture-close-1";
      const source: RecordingContinuationSource = {
        subscribe: () => ({ close() {} }),
        ingress: {
          authorize: async () => ({
            source: "recording_fork",
            channels: ["inbound", "outbound"],
          }),
        },
        closure: {
          resolve: async () => ({
            endMs: 1000,
            endedAt: END,
            closedEventId,
            checkpointRefs: closureCheckpointRefs,
          }),
        },
      };
      const continuation = new RecordingContinuation(store, journal, source);
      const session = "session-fixture";
      const inboundSegment = await continuation.recordFork(
        session,
        SCOPE,
        "fixture-fork",
        {
          ...SCOPE,
          channel: "inbound",
          startMs: 0,
          endMs: 1000,
          utcStart: START,
          utcEnd: END,
          bytes: Uint8Array.of(1, 2, 3, 4),
        },
      );
      const outboundSegment = await continuation.recordFork(
        session,
        SCOPE,
        "fixture-fork",
        {
          ...SCOPE,
          channel: "outbound",
          startMs: 0,
          endMs: 1000,
          utcStart: START,
          utcEnd: END,
          bytes: Uint8Array.of(9, 10, 11, 12),
        },
      );

      // Seal a checkpoint manifest independently (mirrors an API-side
      // pre-booking checkpoint write) over the two real recorded segments.
      const manifests = new ImmutableRecordingManifests(store);
      const checkpointRef = await manifests.seal({
        schemaVersion: 1,
        scope: SCOPE,
        startMs: 0,
        endMs: 1000,
        segments: [inboundSegment, outboundSegment],
      });

      // A trusted close that claims a checkpoint index this call's own
      // journal never recorded (via `recordCheckpoint`) is rejected --
      // sealing a checkpoint manifest alone is never enough; the API
      // checkpoint event and the trusted closure's own index must agree.
      closureCheckpointRefs = [checkpointRef];
      await expect(
        continuation.recordClosure(session, SCOPE, "any"),
      ).rejects.toThrow(/Trusted closure checkpoint index mismatch/);
      expect(
        (rows as { kind: string }[]).filter((event) => event.kind === "closure")
          .length,
      ).toBe(0);

      if (
        scenario === "published before closure" ||
        scenario === "checkpoint reply lost"
      ) {
        await continuation.recordCheckpoint(session, SCOPE, checkpointRef);
      } else {
        closureCheckpointRefs = [];
        publishConcurrentCheckpoint = async () => {
          await continuation.recordCheckpoint(session, SCOPE, checkpointRef);
          closureCheckpointRefs = [checkpointRef];
          if (scenario === "closure identity changed")
            closedEventId = "another-close";
        };
      }

      const closing = continuation.recordClosure(session, SCOPE, "any");
      if (scenario === "closure identity changed") {
        await expect(closing).rejects.toThrow(
          "voice_recording_closure_checkpoint_index_changed",
        );
      } else {
        await closing;
      }
      expect(
        (await journal.read(session)).filter((e) => e.kind === "closure"),
      ).toEqual(
        scenario === "closure identity changed"
          ? []
          : [
              expect.objectContaining({
                payload: expect.objectContaining({
                  checkpointRefs: [checkpointRef],
                }),
              }),
            ],
      );
    },
  );
});

describe("UV-REC-002: ConfirmedRecordingManifests checkpoint sealing (consent/epoch/playback boundaries)", () => {
  function windowOf(
    startMs: number,
    endMs: number,
  ): {
    startMs: number;
    endMs: number;
    timingSource: "provider";
    timingPrecision: "exact";
  } {
    return {
      startMs,
      endMs,
      timingSource: "provider",
      timingPrecision: "exact",
    };
  }

  it("rejects sealing without a trusted consent receipt, when playback was only a local send (not provider-confirmed), or when confirmation binds a stale media epoch -- and seals exactly once a verified ledger pairs with the two recorded directions", async () => {
    const storage = new FakeGcsStorage();
    const client = makeGcsClient(storage);
    const store = new ObjectStoreRecorderObjectStore(client);
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-2",
      recordingId: "recording-2",
      legId: "leg-2",
    };
    const ingress: RecorderIngress = {
      authorize: async () => ({
        source: "recording_fork",
        channels: ["inbound", "outbound"],
      }),
    };
    const recorder = new SealedRecorder(ingress, store);
    const segments = [];
    for (const [channel, value] of [
      ["inbound", 1],
      ["outbound", 9],
    ] as const) {
      segments.push(
        await recorder.seal("fixture-fork", {
          ...scope,
          channel,
          startMs: 0,
          endMs: 1000,
          utcStart: START,
          utcEnd: END,
          bytes: Uint8Array.of(value, value + 1, value + 2, value + 3),
        }),
      );
    }

    const binding: ConfirmationBinding = {
      scope,
      snapshotHash: "a".repeat(64),
      readbackPlaybackId: "fixture-readback",
      mediaEpoch: 4,
    };
    const trustedReceipt = {
      ...binding,
      disclosure: windowOf(0, 100),
      corrections: [windowOf(110, 140)],
      readback: {
        ...windowOf(150, 500),
        completedEventId: "fixture-played",
        outcome: "completed" as const,
        completionSource: "provider_playback" as const,
        sequence: 10,
      },
      confirmation: {
        method: "speech" as const,
        eventId: "fixture-affirmed",
        readbackPlaybackId: binding.readbackPlaybackId,
        snapshotHash: binding.snapshotHash,
        mediaEpoch: binding.mediaEpoch,
        sequence: 11,
        affirmation: windowOf(520, 680),
      },
    };
    let receipt: RecordedConfirmationReceipt | null = null;
    const checkpoints = new ConfirmedRecordingManifests(
      new ImmutableRecordingManifests(store),
      {
        resolve: async (credential, current) => {
          expect(credential).toBe("fixture-confirmation-ledger");
          expect(current).toEqual(binding);
          return receipt ? structuredClone(receipt) : null;
        },
      },
    );
    const manifest = {
      schemaVersion: 1 as const,
      scope,
      startMs: 0,
      endMs: 1000,
      segments,
    };
    const seal = () =>
      checkpoints.seal("fixture-confirmation-ledger", manifest, binding);
    const writes = () =>
      storage.calls.filter((call) => call.method === "PUT").length;
    const before = writes();

    await expect(seal()).rejects.toThrow(
      /Missing trusted confirmation receipt/,
    );

    receipt = {
      ...trustedReceipt,
      readback: {
        ...trustedReceipt.readback,
        completionSource: "local_send" as const,
      },
    };
    await expect(seal()).rejects.toThrow(/Readback playback not proven/);

    receipt = {
      ...trustedReceipt,
      confirmation: { ...trustedReceipt.confirmation, mediaEpoch: 3 },
    };
    await expect(seal()).rejects.toThrow(/Confirmation media epoch mismatch/);
    expect(writes()).toBe(before);

    receipt = trustedReceipt;
    const ref = await seal();
    expect(writes()).toBe(before + 1);
    expect(ref.objectVersion).toMatch(/^[0-9]+$/);
    expect(ref.checksum).toMatch(/^[a-f0-9]{64}$/);

    const read = (checkpointRef: typeof ref) =>
      checkpoints.readTrusted(
        "fixture-confirmation-ledger",
        binding,
        checkpointRef,
      );
    const confirmed = await read(ref);
    expect(confirmed.confirmationReceipt).toEqual(trustedReceipt);

    await expect(read({ ...ref, objectVersion: "99999" })).rejects.toThrow();

    receipt = null;
    await expect(read(ref)).rejects.toThrow(
      /Missing trusted confirmation receipt/,
    );
    expect(writes()).toBe(before + 1);
  });
});

/**
 * UV-REC-002 negative fixtures: the real ARI/Stasis surface this worker's
 * `PbxGateway` composes (`../../../apps/voice-media-worker/src/pbx/pbx-
 * gateway.ts`) exposes `media.ready`/`audio.inbound`/`media.closed`/
 * `call.media_attached`/`media.started` and the underlying controller's own
 * `call.admitted`/`call.ended`/`call.rejected` -- no recording-fork or
 * trusted-closure event exists anywhere in that surface today (baseline:
 * `.local/supervisor-monitor-20261202/1214-rec-002-exact-pbx-recording-
 * authority-baseline.json`). `StasisCallController`'s own two early-StasisEnd
 * races (never admits, never allocates ExternalMedia) are already fully
 * regression-tested in UV-PBX-002's own suite ("fails closed when a
 * hangup/StasisEnd races ahead of a still-pending admission", and the
 * `createBridgeGate`/`addToBridgeGate` cases at
 * `tests/unit/voice-native-sip-gcp/uv-pbx-002.test.ts:1607` /
 * `tests/unit/voice-native-sip-gcp/uv-pbx-002.test.ts:1704`); this suite
 * does not re-litigate that controller logic, only confirms the two race
 * shapes documented for REC-002's own baseline never produce anything a
 * recording continuation could attach to.
 */
class FakeAriClient implements AriClient {
  readonly calls: string[] = [];
  readonly hungUp: string[] = [];
  readonly bridgeMembership = new Map<string, Set<string>>();
  private nextExternalMediaChannelId = 1;
  /** Holds `createBridge` open for a specific bridge id until resolved --
   * same one-shot gating convention as `uv-pbx-002.test.ts`'s own
   * `FakeAriClient`, lets a test simulate a hangup/StasisEnd racing in
   * while this call's own bridge-create is still pending. */
  createBridgeGate?: { bridgeId: string; promise: Promise<void> };

  async answerChannel(channelId: string): Promise<void> {
    this.calls.push(`answer:${channelId}`);
  }

  async hangupChannel(channelId: string): Promise<void> {
    this.calls.push(`hangup:${channelId}`);
    this.hungUp.push(channelId);
  }

  async createBridge(bridgeId: string): Promise<{ id: string }> {
    this.calls.push(`createBridge:${bridgeId}`);
    this.bridgeMembership.set(bridgeId, new Set());
    if (this.createBridgeGate?.bridgeId === bridgeId) {
      const gate = this.createBridgeGate;
      delete this.createBridgeGate;
      await gate.promise;
    }
    return { id: bridgeId };
  }

  async addChannelToBridge(bridgeId: string, channelId: string): Promise<void> {
    this.calls.push(`addToBridge:${bridgeId}:${channelId}`);
    this.bridgeMembership.get(bridgeId)?.add(channelId);
  }

  async removeChannelFromBridge(
    bridgeId: string,
    channelId: string,
  ): Promise<void> {
    this.calls.push(`removeFromBridge:${bridgeId}:${channelId}`);
    this.bridgeMembership.get(bridgeId)?.delete(channelId);
  }

  async destroyBridge(bridgeId: string): Promise<void> {
    this.calls.push(`destroyBridge:${bridgeId}`);
    this.bridgeMembership.delete(bridgeId);
  }

  async createExternalMediaChannel(
    params: CreateExternalMediaChannelParams,
  ): Promise<AriChannel> {
    this.calls.push(`createExternalMedia:${params.data}:${params.format}`);
    const id = `em-${this.nextExternalMediaChannelId++}`;
    return { id, name: `WebSocket/conn-${id}/1`, channelvars: {} };
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function inboundStasisStart(channelId: string, dnis: string, ani: string) {
  return {
    type: "StasisStart" as const,
    application: "drts-voice",
    args: [dnis, ani],
    channel: { id: channelId, name: `PJSIP/carrier-trunk-${channelId}` },
  };
}

const CONTROLLER_OPTIONS = {
  stasisAppName: "drts-voice",
  carrierEndpointName: "carrier-trunk",
  negotiatedFormat: "ulaw",
};

const FIXTURE_LINE_CAPABILITY: VoiceCapabilityTokenEnvelope = {
  token: "fixture-line-capability-token",
  tokenType: "Bearer" as const,
  expiresIn: 120,
  claims: {
    iss: "fixture-issuer",
    aud: "voice-tool-gateway" as const,
    exp: 2100000000,
    iat: 1700000000,
    servicePrincipalId: "fixture-admitter",
    voiceSessionId: "session-1",
    resourceScopeId: "22222222-2222-4222-8222-222222222222",
    routeProfileVersion: 1,
    leaseEpoch: 0,
    scopes: ["session_execute"],
  },
};

describe("UV-REC-002: PBX lifecycle signals are not a trusted recording source", () => {
  it("never admits a session (so no recording scope ever exists to attach) when a hangup/StasisEnd races ahead of a still-pending admission", async () => {
    const ari = new FakeAriClient();
    const gate = deferred<PbxCallAdmission>();
    const admission: PbxAdmissionPort = {
      admitCall: vi.fn(async () => gate.promise),
    };
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const admitted = vi.fn();
    controller.on("call.admitted", admitted);

    const started = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve({
      sessionId: "session-1",
      callAuthorityToken: "token-1",
      lineCapability: FIXTURE_LINE_CAPABILITY,
    });
    await started;

    expect(admitted).not.toHaveBeenCalled();
    expect(
      ari.calls.some(
        (c) =>
          c.startsWith("answer:") ||
          c.startsWith("createBridge:") ||
          c.startsWith("createExternalMedia:"),
      ),
    ).toBe(false);
    // No admitted session/scope ever existed for this channel, so nothing
    // in this worker's recording layer (`RecordingContinuation.attach`,
    // `createVoiceRecordingContinuation`) could ever have been reached for
    // it -- there is no `voiceSessionId`/`RecordingScope` to attach with.
  });

  it("never allocates ExternalMedia (so no recording fork channel ever opens) when a hangup/StasisEnd races in while this call's own bridge-create is still pending", async () => {
    const ari = new FakeAriClient();
    const gate = deferred<void>();
    ari.createBridgeGate = {
      bridgeId: "bridge-session-1",
      promise: gate.promise,
    };
    const admission: PbxAdmissionPort = {
      admitCall: vi.fn(async () => ({
        sessionId: "session-1",
        callAuthorityToken: "token-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      })),
    };
    const controller = new StasisCallController(
      ari,
      admission,
      CONTROLLER_OPTIONS,
    );
    const ended = vi.fn();
    controller.on("call.ended", ended);

    const started = controller.handleEvent(
      inboundStasisStart("chan-1", "0288001000", "0912345678"),
    );
    await vi.waitFor(() => {
      expect(ari.calls).toContain("createBridge:bridge-session-1");
    });

    await controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-1", name: "PJSIP/carrier-trunk-chan-1" },
    });
    gate.resolve();
    await started;

    expect(ari.calls.some((c) => c.startsWith("createExternalMedia:"))).toBe(
      false,
    );
    expect(ari.calls.some((c) => c.startsWith("addToBridge:"))).toBe(false);
    expect(ended).toHaveBeenCalled();
    // Bidirectional recording-fork authorization is always scoped to an
    // ExternalMedia-attached leg -- with none ever allocated here, this
    // worker's own `RecorderIngress.authorize` can never be reached for
    // this channel either.
  });

  it("rejects a recording-continuation close attempt driven only by a transport/media-closed-style signal, never a trusted call-authority closure credential", async () => {
    const storage = new FakeGcsStorage();
    const client = makeGcsClient(storage);
    const store = new ObjectStoreRecorderObjectStore(client);
    const rows: unknown[] = [];
    const journal: RecordingContinuationJournal = {
      read: async () => structuredClone(rows) as never,
      append: async (_id, event) => {
        rows.push(structuredClone(event));
        return structuredClone(event) as never;
      },
    };
    // This source's `closure.resolve` only ever trusts the one credential a
    // real `VoiceCallAuthorityVerifier`-backed closure source would mint
    // (UV-PBX-002's own `createPbxCallAuthorityVerifierFromEnv`) -- never a
    // bare PBX-gateway lifecycle signal.
    const source: RecordingContinuationSource = {
      subscribe: () => ({ close() {} }),
      ingress: {
        authorize: async () => ({
          source: "recording_fork",
          channels: ["inbound", "outbound"],
        }),
      },
      closure: {
        resolve: async (credential) =>
          credential === "pbx-call-authority-verified-close"
            ? {
                endMs: 1000,
                endedAt: END,
                closedEventId: "close-1",
                checkpointRefs: [],
              }
            : null,
      },
    };
    const continuation = new RecordingContinuation(store, journal, source);
    await continuation.recordFork("session-fixture", SCOPE, "fixture-fork", {
      ...SCOPE,
      channel: "inbound",
      startMs: 0,
      endMs: 1000,
      utcStart: START,
      utcEnd: END,
      bytes: Uint8Array.of(1, 2, 3, 4),
    });

    const writesBefore = storage.calls.filter(
      (call) => call.method === "PUT",
    ).length;
    for (const untrustedSignal of [
      "media.closed:carrier_hangup",
      "outbound_frame_sent",
      "audio.inbound",
    ]) {
      await expect(
        continuation.recordClosure("session-fixture", SCOPE, untrustedSignal),
      ).rejects.toThrow(RecordingEvidenceError);
    }
    expect(storage.calls.filter((call) => call.method === "PUT").length).toBe(
      writesBefore,
    );
    expect(
      (rows as { kind: string }[]).filter((event) => event.kind === "closure")
        .length,
    ).toBe(0);
  });
});

/**
 * UV-REC-002 review findings `1249-rec-002-gce-token-scope-pre-review.json`
 * and `1255-rec-002-gcs-stalled-transport-pre-review.json`: neither the
 * metadata-server access-token fetch nor `GcsObjectStoreClient`'s own XML
 * API fetch previously carried any deadline, so a transport that accepted
 * the connection but never answered left the caller's own `await` pending
 * forever. These fixtures model exactly that: a double that never settles
 * its own promise unless the request's `signal` aborts, which is exactly
 * how a real stalled `fetch` call behaves under a real `AbortSignal`.
 */
function stalledFetch(): typeof fetch {
  return (async (_input, init) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal | undefined | null;
      signal?.addEventListener("abort", () => {
        reject(new Error(`stalled transport aborted: ${signal.reason}`));
      });
    });
  }) as typeof fetch;
}

describe("UV-REC-002: bounded deadlines on the metadata-server and GCS XML API transports", () => {
  it("GoogleMetadataGcsAccessTokenSource.getAccessToken fails closed on a stalled metadata-server transport instead of hanging forever", async () => {
    const source = new GoogleMetadataGcsAccessTokenSource({
      fetchImpl: stalledFetch(),
      requestTimeoutMs: 20,
    });
    await expect(source.getAccessToken()).rejects.toThrow(
      /Unable to reach the GCP metadata server for a GCS access token/,
    );
  });

  it("GcsObjectStoreClient fails closed on a stalled GCS XML API transport instead of hanging forever, for both PUT and GET", async () => {
    const client = new GcsObjectStoreClient(
      { bucket: "voice-recording-test", maxAttempts: 1, requestTimeoutMs: 20 },
      {
        accessTokenSource: {
          getAccessToken: async () => FIXTURE_METADATA_TOKEN,
        },
        fetchImpl: stalledFetch(),
      },
    );
    await expect(
      client.putObjectVersion("key-1", Uint8Array.of(1, 2, 3), {}),
    ).rejects.toThrow(/unable to reach storage for PUT/);
    await expect(client.getObjectVersion("key-1", "1")).rejects.toThrow(
      /unable to reach storage for GET/,
    );
  });
});

/**
 * UV-REC-002: `createPbxRecordingContinuationSource`
 * (`../../../apps/voice-media-worker/src/recording/pbx-recording-source.ts`)
 * is the real, non-test-only `RecordingContinuationSource` `server.ts`'s
 * `main()` now wires into `createVoiceRecordingContinuation`. `ingress`/
 * `closure` must stay fail-closed (no fabricated recording-fork
 * authorization or trusted call-closure exists anywhere upstream of this
 * worker yet -- see `1214-rec-002-exact-pbx-recording-authority-
 * baseline.json`/`1243-rec-002-pbx-admission-canonical-recording-
 * binding.json`), and `subscribe` must never treat this call's own
 * ARI-confirmed `call.ended`/`call.rejected` lifecycle as a trusted
 * recording closure -- same invariant the "PBX lifecycle signals are not a
 * trusted recording source" suite above already establishes for
 * `RecordingContinuation` directly, now also asserted at this source's own
 * boundary.
 */
describe("UV-REC-002: createPbxRecordingContinuationSource", () => {
  it("ingress.authorize always fails closed -- no fabricated recording-fork grant", async () => {
    const source = createPbxRecordingContinuationSource(new EventEmitter());
    await expect(
      source.ingress.authorize("any-credential", SCOPE),
    ).rejects.toThrow(RecordingEvidenceError);
  });

  it("closure.resolve always returns null -- no fabricated trusted closure", async () => {
    const source = createPbxRecordingContinuationSource(new EventEmitter());
    await expect(
      source.closure.resolve("any-credential", SCOPE),
    ).resolves.toBeNull();
  });

  it("replays a real end-of-call segment completion instead of dropping it when a live pre-booking-checkpoint read (sealLiveSegments) is still writing the same direction", async () => {
    const sessionId = "session-live-write-race";
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-race",
      recordingId: "recording-race",
      legId: "leg-race",
    };
    const gateway = Object.assign(new EventEmitter(), {
      readActivePairedRecording: async () => ({
        captureId: "capture-race",
        carrierChannelId: "carrier-race",
        startMs: 0,
        endMs: 500,
        utcStart: START,
        utcEnd: new Date(Date.parse(START) + 500).toISOString(),
        inbound: Buffer.alloc(8_000, 17),
        outbound: Buffer.alloc(8_000, 29),
      }),
    });
    const source = createPbxRecordingContinuationSource(gateway);
    const released = deferred<void>();
    const started: string[] = [];
    const forked: string[] = [];
    const fork = vi.fn(
      async (event: {
        input: { channel: string; startMs: number; endMs: number };
      }) => {
        const key = `${event.input.channel}:${event.input.startMs}-${event.input.endMs}`;
        started.push(key);
        if (key === "inbound:0-500") {
          // The live pre-booking-checkpoint read's own durable write for
          // "inbound" -- held open to simulate it still being in flight
          // when the real end-of-call completion arrives below.
          await released.promise;
        }
        forked.push(key);
      },
    );
    const handle = source.subscribe(sessionId, scope, {
      fork,
      checkpoint: vi.fn(),
      closed: vi.fn(async () => {}),
    });
    try {
      const live = source.sealLiveSegments!(
        sessionId,
        scope,
        500,
        AbortSignal.timeout(2_000),
      );
      // `sealLiveSegments` writes "inbound" before "outbound"; wait until
      // its own fork call for "inbound" has started (and is now blocked)
      // before racing the real end-of-call completion against it.
      await vi.waitFor(() => expect(started).toContain("inbound:0-500"));
      expect(forked).not.toContain("inbound:0-500");

      // The call ends and the real, final ARI completion for "inbound"
      // arrives while that direction's live write is still in flight.
      gateway.emit("call.ended", { channelId: "carrier-race", sessionId });
      gateway.emit("call.recording_call_ended", {
        sessionId,
        endedAt: new Date(Date.parse(START) + 1_000).toISOString(),
      });
      gateway.emit("call.recording_segment_ready", {
        sessionId,
        channel: "in",
        bytes: new Uint8Array(16_000).fill(17),
        durationMs: 1_000,
        recordingStartedAt: START,
        name: "final-in",
        pairedCaptureId: "capture-race",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(forked).not.toContain("inbound:0-1000");

      // Releasing the live write lets it settle. The checkpoint attempt
      // itself still correctly fails closed -- the call ended before
      // "outbound" was ever covered, live or real -- but the real
      // "inbound" completion must still be replayed, never silently
      // dropped just because it raced this failed checkpoint attempt.
      released.resolve();
      await expect(live).rejects.toThrow(
        "Call ended while sealing the live checkpoint segment",
      );
      await vi.waitFor(() => expect(forked).toContain("inbound:0-1000"));
    } finally {
      handle.close();
    }
  });

  it("subscribe filters this call's own real PBX admitted/ended/rejected lifecycle by sessionId, but never calls fork/checkpoint/closed from it", async () => {
    const gateway = new EventEmitter();
    const source = createPbxRecordingContinuationSource(gateway);
    const fork = vi.fn();
    const checkpoint = vi.fn();
    const closed = vi.fn();
    const handle = source.subscribe("session-mine", SCOPE, {
      fork,
      checkpoint,
      closed,
    });

    gateway.emit("call.admitted", {
      channelId: "chan-other",
      sessionId: "session-other",
    });
    gateway.emit("call.admitted", {
      channelId: "chan-mine",
      sessionId: "session-mine",
    });
    gateway.emit("call.ended", {
      channelId: "chan-other",
      sessionId: "session-other",
      reason: "hangup_request",
    });
    gateway.emit("call.ended", {
      channelId: "chan-mine",
      sessionId: "session-mine",
      reason: "hangup_request",
    });
    gateway.emit("call.rejected", {
      channelId: "chan-mine",
      sessionId: "session-mine",
      reason: "media_setup_failed",
    });

    expect(fork).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();

    handle.close();
    expect(gateway.listenerCount("call.admitted")).toBe(0);
    expect(gateway.listenerCount("call.ended")).toBe(0);
    expect(gateway.listenerCount("call.rejected")).toBe(0);
  });

  it("observes this call's real ARI-confirmed call.admitted and call.ended through a genuine PbxGateway/StasisCallController, still without ever calling closed", async () => {
    class RelayFakeAriClient implements AriClient {
      async answerChannel(): Promise<void> {}
      async hangupChannel(): Promise<void> {}
      async createBridge(bridgeId: string): Promise<{ id: string }> {
        return { id: bridgeId };
      }
      async addChannelToBridge(): Promise<void> {}
      async removeChannelFromBridge(): Promise<void> {}
      async destroyBridge(): Promise<void> {}
      async createExternalMediaChannel(): Promise<AriChannel> {
        return {
          id: "em-relay-1",
          name: "WebSocket/conn-relay-1/1",
          channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-relay-1" },
        };
      }
    }
    const noopSocketFactory = () => ({
      send: () => {},
      close: () => {},
      addEventListener: () => {},
    });
    const admissionPort: PbxAdmissionPort = {
      admitCall: async () => ({
        sessionId: "session-relay-1",
        callAuthorityToken: "token-relay-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      }),
    };
    const gateway = new PbxGateway(
      {
        ...CONTROLLER_OPTIONS,
        ariHttpBaseUrl: "http://fixture-ari.invalid",
        ariWsBaseUrl: "ws://fixture-ari.invalid",
        ariUsername: "fixture-user",
        ariPassword: "fixture-pass",
      },
      new RelayFakeAriClient(),
      admissionPort,
      noopSocketFactory,
      noopSocketFactory,
    );
    const source = createPbxRecordingContinuationSource(gateway);
    const closed = vi.fn();
    const handle = source.subscribe("session-relay-1", SCOPE, {
      fork: vi.fn(),
      checkpoint: vi.fn(),
      closed,
    });
    const admitted = vi.fn();
    gateway.on("call.admitted", admitted);

    await gateway.controller.handleEvent(
      inboundStasisStart("chan-relay-1", "0288001000", "0912345678"),
    );
    expect(admitted).toHaveBeenCalledWith({
      channelId: "chan-relay-1",
      sessionId: "session-relay-1",
    });

    await gateway.controller.handleEvent({
      type: "ChannelHangupRequest",
      application: "drts-voice",
      channel: { id: "chan-relay-1", name: "PJSIP/carrier-trunk-chan-relay-1" },
    });

    expect(closed).not.toHaveBeenCalled();
    handle.close();
  });
});

/**
 * UV-REC-002 review finding `1345-rec-002-11029f20-published-exact-
 * review.json`: "normal main constructs a recording source but the source
 * rejects all ingress, emits no recording callbacks, and returns no
 * closure". This suite drives a REAL `StasisCallController`/`PbxGateway`
 * all the way to `media_attached` (reusing the same admission/bridge/
 * ExternalMedia fixtures as the "PBX lifecycle signals" suite above, plus
 * one more step: the ExternalMedia leg's own `StasisStart`, which those
 * tests never reach) with an `AriClient` double that DOES implement the
 * four optional directional-recording methods, then delivers real ARI
 * `RecordingFinished`/`RecordingFailed` events through `handleEvent` --
 * never calling `createPbxRecordingContinuationSource`'s own internals
 * directly -- to prove `ingress.authorize`/`subscribe`'s `fork`/`closed`
 * now activate for a genuinely-completed PBX recording, while every
 * existing fail-closed fixture above (unknown credential, no recording
 * capability on the `AriClient`) is untouched and still passes.
 */
describe("UV-REC-002: createPbxRecordingContinuationSource over a real directional-recording PbxGateway", () => {
  class DirectionalRecordingAriClient extends FakeAriClient {
    readonly storedFiles = new Map<string, Uint8Array>();

    verifyPairedRecordingBridge: NonNullable<
      AriClient["verifyPairedRecordingBridge"]
    > = async () => {};

    async createExternalMediaChannel(
      params: CreateExternalMediaChannelParams,
    ): Promise<AriChannel> {
      this.calls.push(`createExternalMedia:${params.data}:${params.format}`);
      return {
        id: "em-dir-1",
        name: "WebSocket/conn-dir-1/1",
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-dir-1" },
      };
    }

    async createSnoopChannel(
      params: CreateSnoopChannelParams,
    ): Promise<AriChannel> {
      this.calls.push(
        `snoop:${params.sourceChannelId}:${params.spy}:${params.snoopId}`,
      );
      return {
        id: params.snoopId,
        name: `Snoop/${params.sourceChannelId}-${params.snoopId}`,
      };
    }

    async recordChannel(
      channelId: string,
      params: RecordChannelParams,
    ): Promise<{ name: string }> {
      this.calls.push(`record:${channelId}:${params.name}`);
      return { name: params.name };
    }

    async stopRecording(name: string): Promise<void> {
      this.calls.push(`stopRecording:${name}`);
    }

    async getStoredRecordingFile(name: string): Promise<Uint8Array> {
      const bytes = this.storedFiles.get(name);
      if (!bytes) throw new Error(`no stored file fixture for ${name}`);
      return bytes;
    }
  }

  function recordingFinishedEvent(
    name: string,
    targetUri: string,
    durationSec: number,
  ) {
    return {
      type: "RecordingFinished" as const,
      application: "drts-voice",
      recording: {
        name,
        format: "wav",
        target_uri: targetUri,
        duration: durationSec,
      },
    };
  }

  function recordingFailedEvent(name: string, targetUri: string) {
    return {
      type: "RecordingFailed" as const,
      application: "drts-voice",
      recording: {
        name,
        format: "wav",
        target_uri: targetUri,
        cause: "hangup",
      },
    };
  }

  /** A genuine Asterisk-shaped "wav" stored recording -- 44-byte RIFF/WAVE
   * header, 8 kHz mono 16-bit PCM -- so `StasisCallController`'s own
   * `getAsteriskWavDurationMs` (which now measures real stored samples
   * rather than trusting `event.recording.duration`) accepts it and
   * derives exactly `durationMs` from the data it actually contains. */
  function recordingWav(durationMs: number, firstSamples: number[] = []) {
    const wav = Buffer.alloc(44 + durationMs * 16);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8_000, 24);
    wav.writeUInt32LE(16_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(wav.length - 44, 40);
    wav.set(firstSamples, 44);
    return wav;
  }

  async function attachCallMedia(
    ari: DirectionalRecordingAriClient,
    gateway: PbxGateway,
    channelId: string,
    sessionId: string,
  ) {
    await gateway.controller.handleEvent(
      inboundStasisStart(channelId, "0288001000", "0912345678"),
    );
    await vi.waitFor(() => {
      expect(ari.calls).toContain(`createExternalMedia:${sessionId}:ulaw`);
    });
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: "drts-voice",
      args: [sessionId],
      channel: { id: "em-dir-1", name: "WebSocket/conn-dir-1/1" },
    });
    expect(
      gateway.controller.handleExternalMediaTextFrame(
        "conn-dir-1",
        "MEDIA_START connection_id:conn-dir-1 channel:WebSocket/conn-dir-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
      ),
    ).toMatchObject({ kind: "media_start", sessionId });
  }

  async function admitAndAttach(
    ari: DirectionalRecordingAriClient,
    gateway: PbxGateway,
    channelId: string,
    sessionId: string,
  ) {
    await attachCallMedia(ari, gateway, channelId, sessionId);
    await gateway.activateAuthorizedRecording(sessionId, `grant-${sessionId}`);
    await vi.waitFor(() => {
      expect(ari.calls).toContain(
        `record:snoop-in-${sessionId}:rec-in-${sessionId}`,
      );
      expect(ari.calls).toContain(
        `record:snoop-out-${sessionId}:rec-out-${sessionId}`,
      );
    });
  }

  function makeGateway(
    ari: DirectionalRecordingAriClient,
    attachRecording: PbxRecordingAttacher = async () => ({ close() {} }),
    pairedRecording = false,
  ) {
    const admissionPort: PbxAdmissionPort = {
      admitCall: async ({ providerCallId }) => ({
        sessionId: `session-${providerCallId}`,
        carrierLegId: `fixture-leg-${providerCallId}`,
        callAuthorityToken: `token-${providerCallId}`,
        lineCapability: FIXTURE_LINE_CAPABILITY,
        recordingEligible: true,
      }),
    };
    const noopSocketFactory = () => ({
      send: () => {},
      close: () => {},
      addEventListener: () => {},
    });
    return new PbxGateway(
      {
        ...CONTROLLER_OPTIONS,
        pairedRecording,
        ariHttpBaseUrl: "http://fixture-ari.invalid",
        ariWsBaseUrl: "ws://fixture-ari.invalid",
        ariUsername: "fixture-user",
        ariPassword: "fixture-pass",
      },
      ari,
      admissionPort,
      noopSocketFactory,
      noopSocketFactory,
      attachRecording,
    );
  }

  it.each([
    "ready",
    "short-outbound",
    "wrong-target",
    "stopped-during-read",
    "finalized-header",
  ] as const)(
    "reads both directional WAV prefixes while the ARI recording is live (%s)",
    async (mode) => {
      const channelId = "chan-dir-live";
      const sessionId = `session-${channelId}`;
      const legId = `fixture-leg-${channelId}`;
      const requests: string[] = [];
      const fileReads = new Set<string>();
      const http = new AriHttpClient({
        baseUrl: "https://fixture-ari.invalid",
        ariUsername: "fixture",
        ariPassword: "fixture",
        async fetchImpl(input, options) {
          const path = new URL(input.toString()).pathname;
          expect(new Headers(options?.headers).get("authorization")).toMatch(
            /^Basic\s/,
          );
          requests.push(path);
          const [, kind, name] = /\/recordings\/(live|stored)\/([^/]+)/.exec(
            path,
          )!;
          const direction = name!.startsWith("rec-in-") ? "in" : "out";
          if (kind === "live") {
            return Response.json({
              name,
              format: "wav",
              state:
                mode === "stopped-during-read" && fileReads.has(name!)
                  ? "done"
                  : "recording",
              target_uri:
                mode === "wrong-target" && direction === "out"
                  ? "channel:foreign-snoop"
                  : `channel:snoop-${direction}-${sessionId}`,
            });
          }
          fileReads.add(name!);
          const audio = recordingWav(
            mode === "short-outbound" && direction === "out" ? 5 : 40,
          );
          if (mode !== "finalized-header") {
            audio.writeUInt32LE(0, 4);
            audio.writeUInt32LE(0, 40);
          }
          audio.fill(direction === "in" ? 7 : 9, 44);
          return new Response(audio);
        },
      });
      class AriWithActiveSpool extends DirectionalRecordingAriClient {
        readActiveRecordingPcm = http.readActiveRecordingPcm.bind(http);
      }
      const ari = new AriWithActiveSpool();
      const gateway = makeGateway(ari);
      const sampleCounts = { inbound: 80, outbound: 240 };
      const take = (leg = legId) =>
        gateway.controller.readActiveRecordingPcm(
          sessionId,
          leg,
          sampleCounts,
          AbortSignal.timeout(1_000),
        );
      await attachCallMedia(ari, gateway, channelId, sessionId);
      await expect(take()).rejects.toThrow("pbx_live_recording_unavailable");
      await gateway.activateAuthorizedRecording(
        sessionId,
        "fixture-live-grant",
      );
      await expect(take("other-leg")).rejects.toThrow(
        "pbx_live_recording_unavailable",
      );
      expect(requests).toEqual([]);
      if (mode === "ready") {
        const snapshot = await take();
        expect(snapshot.inbound).toEqual(new Uint8Array(160).fill(7));
        expect(snapshot.outbound).toEqual(new Uint8Array(480).fill(9));
        expect(requests.filter((path) => path.includes("/live/"))).toHaveLength(
          4,
        );
      } else {
        await expect(take()).rejects.toMatchObject({ status: 409 });
      }
      expect(ari.calls.some((call) => call.startsWith("stopRecording:"))).toBe(
        false,
      );
      await gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "drts-voice",
        channel: { id: channelId, name: `PJSIP/carrier-trunk-${channelId}` },
      });
      await expect(take()).rejects.toThrow("pbx_live_recording_unavailable");
    },
  );

  it.each([
    "paired",
    "unpatched",
    "wrong-technology",
    "foreign-peer",
    "extra-peer",
  ] as const)(
    "uses real ARI bridge verification before arming paired recording (%s)",
    async (mode) => {
      const channelId = "route-carrier";
      const sessionId = `session-${channelId}`;
      const order: string[] = [];
      let requestedBridgeId: string | null = null;
      const http = new AriHttpClient({
        baseUrl: "https://pbx-fixture.invalid",
        ariUsername: "fixture-user",
        ariPassword: "fixture-password",
        fetchImpl: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          expect(new Headers(init?.headers).get("authorization")).toMatch(
            /^Basic /,
          );
          const bridgeId = url.searchParams.get("bridgeId");
          if (init?.method === "POST") {
            expect(url.pathname).toBe("/ari/bridges");
            const type = url.searchParams.get("type");
            order.push(`create:${type}`);
            if (type === "mixing") {
              expect(bridgeId).toBe(`bridge-${sessionId}`);
              return Response.json({
                id: bridgeId,
                technology: "simple_bridge",
                bridge_type: "mixing",
              });
            }
            expect(type).toBe("drts_paired");
            requestedBridgeId = bridgeId;
            expect(requestedBridgeId).toMatch(
              new RegExp(`^bridge-${sessionId}-paired-[a-f0-9-]{36}$`),
            );
            if (mode === "unpatched")
              return new Response(null, { status: 500 });
            return Response.json({
              id: requestedBridgeId,
              bridge_type: "mixing",
              technology:
                mode === "wrong-technology" ? "simple_bridge" : "softmix",
              channels: [],
            });
          }
          expect(url.pathname).toBe(`/ari/bridges/${requestedBridgeId}`);
          if (init?.method === "DELETE") {
            order.push("destroy:trial");
            return new Response(null, { status: 204 });
          }
          expect(init?.method).toBe("GET");
          order.push("verify-membership");
          return Response.json({
            id: requestedBridgeId,
            bridge_type: "mixing",
            technology: "softmix",
            channels:
              mode === "foreign-peer"
                ? [channelId, "foreign-media"]
                : mode === "extra-peer"
                  ? [channelId, "em-dir-1", "added-channel"]
                  : ["em-dir-1", channelId],
          });
        },
      });
      class PairedBridgeAriClient extends DirectionalRecordingAriClient {
        createBridge = http.createBridge.bind(http);
        destroyBridge = http.destroyBridge.bind(http);
        verifyPairedRecordingBridge =
          http.verifyPairedRecordingBridge.bind(http);
        armPairedRecording = vi.fn(async (carrier: string) => {
          expect(carrier).toBe(channelId);
          order.push("arm");
        });
        async readPairedRecording(): Promise<never> {
          throw new Error("fixture never reads active PCM");
        }
        async readFinalPairedRecording(): Promise<never> {
          throw new Error("fixture never finalizes PCM");
        }
      }
      const ari = new PairedBridgeAriClient();
      const attach = vi.fn(async () => {
        order.push("attach");
        return { close() {} };
      });
      const gateway = makeGateway(ari, attach, true);
      const setupFailed = vi.fn();
      gateway.controller.on("call.recording_setup_failed", setupFailed);
      await attachCallMedia(ari, gateway, channelId, sessionId);
      expect(ari.armPairedRecording).not.toHaveBeenCalled();
      await gateway.activateAuthorizedRecording(
        sessionId,
        "fixture-recording-grant",
      );

      if (mode === "paired") {
        expect(order).toEqual([
          "create:drts_paired",
          "verify-membership",
          "attach",
          "arm",
        ]);
        expect(setupFailed).not.toHaveBeenCalled();
      } else {
        expect(attach).not.toHaveBeenCalled();
        expect(ari.armPairedRecording).not.toHaveBeenCalled();
        expect(setupFailed).toHaveBeenCalledTimes(1);
        if (mode === "unpatched" || mode === "wrong-technology") {
          expect(order).toEqual([
            "create:drts_paired",
            "destroy:trial",
            "create:mixing",
          ]);
          expect(setupFailed).toHaveBeenCalledWith(
            expect.objectContaining({ reason: "paired_bridge_unavailable" }),
          );
        } else {
          expect(order).toEqual(["create:drts_paired", "verify-membership"]);
          expect(setupFailed).toHaveBeenCalledWith(
            expect.objectContaining({
              reason: "paired_bridge_membership_unavailable",
            }),
          );
        }
      }
    },
  );

  it("does not attach or arm after StasisEnd races the paired bridge membership check", async () => {
    const channelId = "route-hangup";
    const sessionId = `session-${channelId}`;
    let confirmMembership!: () => void;
    const membership = new Promise<void>((resolve) => {
      confirmMembership = resolve;
    });
    class DelayedPairedBridgeAriClient extends DirectionalRecordingAriClient {
      verifyPairedRecordingBridge = vi.fn(async () => membership);
      armPairedRecording = vi.fn(async () => {});
      async readPairedRecording(): Promise<never> {
        throw new Error("no PCM expected");
      }
      async readFinalPairedRecording(): Promise<never> {
        throw new Error("no PCM expected");
      }
    }
    const ari = new DelayedPairedBridgeAriClient();
    const attach = vi.fn(async () => ({ close() {} }));
    const gateway = makeGateway(ari, attach, true);
    await attachCallMedia(ari, gateway, channelId, sessionId);
    const activation = gateway.activateAuthorizedRecording(
      sessionId,
      "fixture-recording-grant",
    );
    await vi.waitFor(() =>
      expect(ari.verifyPairedRecordingBridge).toHaveBeenCalledTimes(1),
    );
    await gateway.controller.handleEvent({
      type: "StasisEnd",
      application: CONTROLLER_OPTIONS.stasisAppName,
      channel: { id: channelId, name: `PJSIP/carrier-trunk-${channelId}` },
      timestamp: new Date().toISOString(),
    });
    confirmMembership();
    await activation;
    expect(attach).not.toHaveBeenCalled();
    expect(ari.armPairedRecording).not.toHaveBeenCalled();
  });

  it.each([
    "matching",
    "rewritten-prefix",
    "different-origin",
    "paired",
    "paired-rewritten-prefix",
  ] as const)(
    "keeps the pre-booking segment generations through a genuine hangup (%s)",
    async (mode) => {
      const channelId = "chan-prefix-finalization";
      const sessionId = `session-${channelId}`;
      const scope = { ...SCOPE, legId: `fixture-leg-${channelId}` };
      const storage = new FakeGcsStorage();
      const store = new ObjectStoreRecorderObjectStore(makeGcsClient(storage));
      const rows: VoiceRecordingContinuationEvent[] = [];
      const closureWrite = deferred<void>();
      const closureStarted = vi.fn();
      let drainResult:
        | Promise<{ drainedSessions: number; timedOut: boolean }>
        | undefined;
      const journal: RecordingContinuationJournal = {
        read: async () => structuredClone(rows),
        append: async (_id, event) => {
          const saved = rows.find((row) => row.eventKey === event.eventKey);
          if (saved) {
            expect(event).toEqual(saved);
            return structuredClone(saved);
          }
          if (mode === "paired" && event.kind === "closure") {
            closureStarted();
            await closureWrite.promise;
          }
          rows.push(structuredClone(event));
          return event;
        },
      };
      const paired = mode === "paired" || mode === "paired-rewritten-prefix";
      const matchesPrefix = mode === "matching" || mode === "paired";
      const fixture = {
        armed: undefined as
          | { channelId: string; captureId: string }
          | undefined,
        terminalReads: 0,
      };
      class PairedRecordingAriClient extends DirectionalRecordingAriClient {
        async armPairedRecording(channelId: string, captureId: string) {
          fixture.armed = { channelId, captureId };
        }

        async readPairedRecording(channelId: string, captureId: string) {
          expect(fixture.armed).toEqual({ channelId, captureId });
          return {
            carrierChannelId: channelId,
            captureId,
            startMs: 0,
            endMs: 1_000,
            utcStart: START,
            utcEnd: END,
            inbound: new Uint8Array(16_000).fill(17),
            outbound: new Uint8Array(16_000).fill(29),
          };
        }

        async readFinalPairedRecording(
          channelId: string,
          captureId: string,
          endedAt: string,
        ) {
          expect(fixture.armed).toEqual({ channelId, captureId });
          expect(endedAt).toEqual(
            new Date(Date.parse(START) + 2_020).toISOString(),
          );
          if (++fixture.terminalReads === 1)
            throw new AriHttpError(404, "waiting for provider sidecar");
          const live = await this.readPairedRecording(channelId, captureId);
          const inbound = new Uint8Array(32_000).fill(31);
          const outbound = new Uint8Array(32_000).fill(43);
          inbound.set(live.inbound);
          outbound.set(live.outbound);
          if (mode === "paired-rewritten-prefix") outbound[0] = 255;
          return {
            ...live,
            endMs: 2_000,
            utcEnd: new Date(Date.parse(START) + 2_000).toISOString(),
            stasisEndAt: endedAt,
            inbound,
            outbound,
          };
        }
      }
      const ari = paired
        ? new PairedRecordingAriClient()
        : new DirectionalRecordingAriClient();
      const gateway = makeGateway(ari, undefined, paired);
      const source = createPbxRecordingContinuationSource(gateway, journal);
      const continuation = new RecordingContinuation(store, journal, source);
      const subscription = continuation.attach(sessionId, scope);
      const recorder = new SealedRecorder(
        {
          authorize: async () => ({
            source: "recording_fork",
            channels: ["inbound", "outbound"],
          }),
        },
        store,
      );
      const origin = Date.parse(START);
      const inputs = [
        { track: "inbound", direction: "in", prefix: 17, tail: 31 },
        { track: "outbound", direction: "out", prefix: 29, tail: 43 },
      ] as const;
      vi.useFakeTimers({ toFake: ["Date"] });
      const expectedFailure = !matchesPrefix
        ? vi.spyOn(console, "warn").mockImplementation(() => {})
        : undefined;
      try {
        await attachCallMedia(ari, gateway, channelId, sessionId);
        const readLive = (legId = scope.legId) =>
          gateway.readActivePairedRecording(
            sessionId,
            legId,
            AbortSignal.timeout(1_000),
          );
        if (paired) {
          expect(fixture.armed).toBeUndefined();
          await expect(readLive()).rejects.toThrow(
            "pbx_paired_recording_unavailable",
          );
        }
        vi.setSystemTime(mode === "different-origin" ? origin + 50 : origin);
        await gateway.activateAuthorizedRecording(
          sessionId,
          "fixture-live-authorization",
        );
        let live: Awaited<ReturnType<typeof readLive>> | undefined;
        if (paired) {
          expect(fixture.armed).toMatchObject({ channelId });
          expect(ari.calls.some((call) => call.startsWith("snoop:"))).toBe(
            false,
          );
          await expect(readLive("another-leg")).rejects.toThrow(
            "pbx_paired_recording_unavailable",
          );
          live = await readLive();
        } else {
          expect(ari.calls).toContain(
            `record:snoop-in-${sessionId}:rec-in-${sessionId}`,
          );
          expect(ari.calls).toContain(
            `record:snoop-out-${sessionId}:rec-out-${sessionId}`,
          );
        }
        vi.setSystemTime(origin + 1_000);
        const admission = {
          admissionId: "fixture-admission",
          principalId: "fixture-principal",
          epoch: 1,
        };
        await continuation.recordAdmission(
          sessionId,
          scope,
          admission,
          "admission",
        );
        await continuation.recordAdmission(
          sessionId,
          scope,
          admission,
          "attachment",
        );
        const saved = await Promise.all(
          inputs.map(({ track, prefix }) =>
            recorder.seal("fixture-live-prefix", {
              ...scope,
              channel: track,
              startMs: 0,
              endMs: 1_000,
              utcStart: START,
              utcEnd: END,
              bytes: live?.[track] ?? new Uint8Array(16_000).fill(prefix),
            }),
          ),
        );
        for (const segment of saved) {
          await journal.append(sessionId, {
            kind: "segment",
            eventKey: `segment:${segment.channel}:0:1000`,
            scope,
            payload: segment,
          });
        }
        const manifests = new ImmutableRecordingManifests(store);
        const checkpointRef = await manifests.seal({
          schemaVersion: 1,
          scope,
          startMs: 0,
          endMs: 1_000,
          segments: saved,
        });
        await continuation.recordCheckpoint(sessionId, scope, checkpointRef);

        vi.setSystemTime(origin + 2_000);
        for (const { direction, prefix, tail } of inputs) {
          const wav = recordingWav(2_000);
          wav.fill(prefix, 44, 16_044);
          wav.fill(tail, 16_044);
          if (mode === "rewritten-prefix" && direction === "out") wav[44] = 255;
          ari.storedFiles.set(`rec-${direction}-${sessionId}`, wav);
        }
        const endedAt = new Date(origin + 2_000).toISOString();
        const carrier = {
          id: channelId,
          name: `PJSIP/carrier-trunk-${channelId}`,
        };
        if (paired) {
          if (mode === "paired") {
            const { MediaWorkerServer } = await vi.importActual<
              typeof import("../../../apps/voice-media-worker/src/server/media-worker-server")
            >(
              "../../../apps/voice-media-worker/src/server/media-worker-server",
            );
            const worker = new MediaWorkerServer({
              drainPbx: (timeout) =>
                gateway.drain(timeout, () => source.hasPendingPersistence),
            });
            drainResult = worker.drain(2_000);
            expect(worker.drain()).toBe(drainResult);
            const rejected = vi.fn();
            gateway.on("call.rejected", rejected);
            await gateway.controller.handleEvent(
              inboundStasisStart(
                "new-during-drain",
                "0288001000",
                "0912345678",
              ),
            );
            expect(rejected).toHaveBeenCalledWith({
              channelId: "new-during-drain",
              reason: "worker_draining",
            });
            expect(ari.calls).toContain("hangup:new-during-drain");
            expect(await readLive()).toEqual(live);
          }
          await gateway.controller.handleEvent({
            type: "ChannelHangupRequest",
            application: CONTROLLER_OPTIONS.stasisAppName,
            channel: carrier,
            timestamp: endedAt,
          });
          await gateway.controller.handleEvent({
            type: "StasisEnd",
            application: CONTROLLER_OPTIONS.stasisAppName,
            channel: { ...carrier, name: "PJSIP/foreign-channel" },
            timestamp: endedAt,
          });
          expect(fixture.terminalReads).toBe(0);
          if (mode === "paired")
            expect(gateway.controller.hasPendingDrainWork).toBe(true);
          await expect(readLive()).rejects.toThrow(
            "pbx_paired_recording_unavailable",
          );
        }
        await gateway.controller.handleEvent({
          type: "StasisEnd",
          application: CONTROLLER_OPTIONS.stasisAppName,
          channel: carrier,
          timestamp: paired ? new Date(origin + 2_020).toISOString() : endedAt,
        });
        for (const { direction } of inputs) {
          await gateway.controller.handleEvent(
            recordingFinishedEvent(
              `rec-${direction}-${sessionId}`,
              `channel:snoop-${direction}-${sessionId}`,
              2,
            ),
          );
        }

        if (!matchesPrefix) {
          await vi.waitFor(() => expect(expectedFailure).toHaveBeenCalled());
          expect(rows.some((row) => row.kind === "closure")).toBe(false);
          await expect(continuation.finalize(sessionId, scope)).rejects.toThrow(
            "Durable call closure unavailable",
          );
          expect((await manifests.read(scope, checkpointRef)).segments).toEqual(
            saved,
          );
          return;
        }
        if (mode === "paired") {
          await vi.waitFor(() => expect(closureStarted).toHaveBeenCalledOnce());
          expect(gateway.controller.hasPendingDrainWork).toBe(false);
          expect(source.hasPendingPersistence).toBe(true);
          expect(rows.some((row) => row.kind === "closure")).toBe(false);
          const probe = {};
          expect(
            await Promise.race([drainResult!, Promise.resolve(probe)]),
          ).toBe(probe);
          closureWrite.resolve();
          await expect(drainResult).resolves.toEqual({
            drainedSessions: 0,
            timedOut: false,
          });
          expect(source.hasPendingPersistence).toBe(false);
        }
        await vi.waitFor(() =>
          expect(
            rows.find((row) => row.kind === "closure")?.payload,
          ).toMatchObject({
            endedAt,
            endMs: 2_000,
            checkpointRefs: [checkpointRef],
          }),
        );
        const finalized = await continuation.finalize(
          sessionId,
          scope,
          admission,
        );
        if (paired) expect(fixture.terminalReads).toBe(2);
        const final = await manifests.read(scope, finalized.manifestRef);
        expect(final.finalization?.checkpointRefs).toEqual([checkpointRef]);
        expect(
          final.segments.filter((segment) => segment.startMs === 0),
        ).toEqual(saved);
        expect(
          final.segments.filter((segment) => segment.startMs === 1_000),
        ).toEqual(
          inputs.map(({ track, tail }) =>
            expect.objectContaining({
              channel: track,
              startMs: 1_000,
              endMs: 2_000,
              checksum: createHash("sha256")
                .update(new Uint8Array(16_000).fill(tail))
                .digest("hex"),
            }),
          ),
        );
      } finally {
        closureWrite.resolve();
        await drainResult;
        subscription.close();
        gateway.stop();
        expectedFailure?.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("seals a real pre-booking checkpoint from the live paired capture before the call ends, never re-reads a window the journal already covers, and fails closed (never a worker clock or DTMF guess) for a window the call ended before ever live-reading", async () => {
    const channelId = "chan-live-checkpoint";
    const sessionId = `session-${channelId}`;
    const scope = { ...SCOPE, legId: `fixture-leg-${channelId}` };
    const storage = new FakeGcsStorage();
    const store = new ObjectStoreRecorderObjectStore(makeGcsClient(storage));
    const rows: VoiceRecordingContinuationEvent[] = [];
    const journal: RecordingContinuationJournal = {
      read: async () => structuredClone(rows),
      append: async (_id, event) => {
        const saved = rows.find((row) => row.eventKey === event.eventKey);
        if (saved) {
          expect(event).toEqual(saved);
          return structuredClone(saved);
        }
        rows.push(structuredClone(event));
        return event;
      },
    };
    let reads = 0;
    // Grows exactly like a real live call: more captured milliseconds become
    // available as time passes, never shrinking or changing its sample zero.
    let liveEndMs = 1_000;
    class PairedRecordingAriClient extends DirectionalRecordingAriClient {
      async armPairedRecording() {}

      async readPairedRecording(channelId: string, captureId: string) {
        reads++;
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: liveEndMs,
          utcStart: START,
          utcEnd: new Date(Date.parse(START) + liveEndMs).toISOString(),
          inbound: new Uint8Array(liveEndMs * 16).fill(17),
          outbound: new Uint8Array(liveEndMs * 16).fill(29),
        };
      }

      async readFinalPairedRecording(
        channelId: string,
        captureId: string,
        endedAt: string,
      ) {
        // Deliberately does not call (and count against) `readPairedRecording`
        // above -- finalization is a real, separate ARI read this fixture
        // does not need to track for this test's own live-read assertions.
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: liveEndMs,
          utcStart: START,
          utcEnd: endedAt,
          stasisEndAt: endedAt,
          inbound: new Uint8Array(liveEndMs * 16).fill(17),
          outbound: new Uint8Array(liveEndMs * 16).fill(29),
        };
      }
    }
    const ari = new PairedRecordingAriClient();
    const gateway = makeGateway(ari, undefined, true);
    const source = createPbxRecordingContinuationSource(gateway, journal);
    const continuation = new RecordingContinuation(store, journal, source);
    const subscription = continuation.attach(sessionId, scope);
    const origin = Date.parse(START);
    const binding: ConfirmationBinding = {
      scope,
      snapshotHash: "a".repeat(64),
      readbackPlaybackId: "fixture-readback",
      mediaEpoch: 4,
    };
    const providerWindow = (startMs: number, endMs: number) => ({
      startMs,
      endMs,
      timingSource: "provider" as const,
      timingPrecision: "exact" as const,
    });
    const receipt: RecordedConfirmationReceipt = {
      ...binding,
      disclosure: providerWindow(0, 100),
      corrections: [],
      readback: {
        ...providerWindow(150, 500),
        completedEventId: "fixture-played",
        outcome: "completed",
        completionSource: "provider_playback",
        sequence: 10,
      },
      confirmation: {
        method: "speech",
        eventId: "fixture-affirmed",
        readbackPlaybackId: binding.readbackPlaybackId,
        snapshotHash: binding.snapshotHash,
        mediaEpoch: binding.mediaEpoch,
        sequence: 11,
        affirmation: providerWindow(520, 680),
      },
    };
    const ledger = { resolve: async () => structuredClone(receipt) };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await attachCallMedia(ari, gateway, channelId, sessionId);
      vi.setSystemTime(origin);
      await gateway.activateAuthorizedRecording(
        sessionId,
        "fixture-live-authorization",
      );
      expect(ari.calls.some((call) => call.startsWith("snoop:"))).toBe(false);
      const admission = {
        admissionId: "fixture-admission",
        principalId: "fixture-principal",
        epoch: 1,
      };
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "admission",
      );
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "attachment",
      );

      vi.setSystemTime(origin + 1_000);
      await expect(
        continuation.sealConfirmedCheckpoint(
          sessionId,
          ledger,
          "fixture-confirmation-ledger",
          binding,
          600,
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toThrow();
      expect(reads).toBe(0);
      expect(rows.filter((row) => row.kind === "segment")).toHaveLength(0);
      const ref = await continuation.sealConfirmedCheckpoint(
        sessionId,
        ledger,
        "fixture-confirmation-ledger",
        binding,
        1_000,
        AbortSignal.timeout(1_000),
      );
      expect(reads).toBe(1);
      expect(rows.filter((row) => row.kind === "segment")).toHaveLength(2);
      expect(
        rows
          .filter((row) => row.kind === "segment")
          .map((row) => row.payload.endMs),
      ).toEqual([1_000, 1_000]);

      // Replay with the exact same window: the journal already covers it,
      // so this must never re-read the live capture.
      const replay = await continuation.sealConfirmedCheckpoint(
        sessionId,
        ledger,
        "fixture-confirmation-ledger",
        binding,
        1_000,
        AbortSignal.timeout(1_000),
      );
      expect(replay).toEqual(ref);
      expect(reads).toBe(1);

      // A larger, still-live window: reads the live capture again and seals
      // only the new tail each direction is still missing.
      liveEndMs = 2_000;
      vi.setSystemTime(origin + 2_000);
      await continuation.sealConfirmedCheckpoint(
        sessionId,
        ledger,
        "fixture-confirmation-ledger",
        binding,
        2_000,
        AbortSignal.timeout(1_000),
      );
      expect(reads).toBe(2);
      expect(rows.filter((row) => row.kind === "segment")).toHaveLength(4);

      const endedAt = new Date(origin + 2_000).toISOString();
      const carrier = {
        id: channelId,
        name: `PJSIP/carrier-trunk-${channelId}`,
      };
      await gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "drts-voice",
        channel: carrier,
        timestamp: endedAt,
      });

      // A window beyond anything ever live-read, now that the call has
      // ended: there is no real evidence for it, so this must fail closed
      // rather than fabricate coverage from a worker clock, DTMF, or the
      // fact that media was once sent.
      await expect(
        continuation.sealConfirmedCheckpoint(
          sessionId,
          ledger,
          "fixture-confirmation-ledger",
          binding,
          3_000,
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toThrow(
        "Call has already ended; use the finalized recording instead",
      );
      expect(reads).toBe(2);
    } finally {
      subscription.close();
      gateway.stop();
      vi.useRealTimers();
    }
  });

  it("never attempts a live paired read (or any new durable write) when the confirmation ledger has no receipt at all for this exact binding", async () => {
    const channelId = "chan-live-checkpoint-no-receipt";
    const sessionId = `session-${channelId}`;
    const scope = { ...SCOPE, legId: `fixture-leg-${channelId}` };
    const storage = new FakeGcsStorage();
    const store = new ObjectStoreRecorderObjectStore(makeGcsClient(storage));
    const rows: VoiceRecordingContinuationEvent[] = [];
    const journal: RecordingContinuationJournal = {
      read: async () => structuredClone(rows),
      append: async (_id, event) => {
        rows.push(structuredClone(event));
        return event;
      },
    };
    let reads = 0;
    class PairedRecordingAriClient extends DirectionalRecordingAriClient {
      async armPairedRecording() {}

      async readPairedRecording(channelId: string, captureId: string) {
        reads++;
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: 1_000,
          utcStart: START,
          utcEnd: END,
          inbound: new Uint8Array(16_000).fill(17),
          outbound: new Uint8Array(16_000).fill(29),
        };
      }

      async readFinalPairedRecording(
        channelId: string,
        captureId: string,
        endedAt: string,
      ) {
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: 1_000,
          utcStart: START,
          utcEnd: endedAt,
          stasisEndAt: endedAt,
          inbound: new Uint8Array(16_000).fill(17),
          outbound: new Uint8Array(16_000).fill(29),
        };
      }
    }
    const ari = new PairedRecordingAriClient();
    const gateway = makeGateway(ari, undefined, true);
    const source = createPbxRecordingContinuationSource(gateway, journal);
    const continuation = new RecordingContinuation(store, journal, source);
    const subscription = continuation.attach(sessionId, scope);
    const origin = Date.parse(START);
    const binding: ConfirmationBinding = {
      scope,
      snapshotHash: "a".repeat(64),
      readbackPlaybackId: "fixture-readback",
      mediaEpoch: 4,
    };
    const ledger = { resolve: async () => null };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await attachCallMedia(ari, gateway, channelId, sessionId);
      vi.setSystemTime(origin);
      await gateway.activateAuthorizedRecording(
        sessionId,
        "fixture-live-authorization",
      );
      const admission = {
        admissionId: "fixture-admission",
        principalId: "fixture-principal",
        epoch: 1,
      };
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "admission",
      );
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "attachment",
      );

      vi.setSystemTime(origin + 1_000);
      await expect(
        continuation.sealConfirmedCheckpoint(
          sessionId,
          ledger,
          "fixture-confirmation-ledger",
          binding,
          1_000,
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toThrow("Missing trusted confirmation receipt");
      expect(reads).toBe(0);
      expect(rows.filter((row) => row.kind === "segment")).toHaveLength(0);
    } finally {
      subscription.close();
      gateway.stop();
      vi.useRealTimers();
    }
  });

  it("never attempts a live paired read when the confirmation ledger lookup throws -- a transient ledger outage is rejected before any live capture, not after", async () => {
    const channelId = "chan-live-checkpoint-ledger-throws";
    const sessionId = `session-${channelId}`;
    const scope = { ...SCOPE, legId: `fixture-leg-${channelId}` };
    const storage = new FakeGcsStorage();
    const store = new ObjectStoreRecorderObjectStore(makeGcsClient(storage));
    const rows: VoiceRecordingContinuationEvent[] = [];
    const journal: RecordingContinuationJournal = {
      read: async () => structuredClone(rows),
      append: async (_id, event) => {
        rows.push(structuredClone(event));
        return event;
      },
    };
    let reads = 0;
    class PairedRecordingAriClient extends DirectionalRecordingAriClient {
      async armPairedRecording() {}

      async readPairedRecording(channelId: string, captureId: string) {
        reads++;
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: 1_000,
          utcStart: START,
          utcEnd: END,
          inbound: new Uint8Array(16_000).fill(17),
          outbound: new Uint8Array(16_000).fill(29),
        };
      }

      async readFinalPairedRecording(
        channelId: string,
        captureId: string,
        endedAt: string,
      ) {
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: 1_000,
          utcStart: START,
          utcEnd: endedAt,
          stasisEndAt: endedAt,
          inbound: new Uint8Array(16_000).fill(17),
          outbound: new Uint8Array(16_000).fill(29),
        };
      }
    }
    const ari = new PairedRecordingAriClient();
    const gateway = makeGateway(ari, undefined, true);
    const source = createPbxRecordingContinuationSource(gateway, journal);
    const continuation = new RecordingContinuation(store, journal, source);
    const subscription = continuation.attach(sessionId, scope);
    const origin = Date.parse(START);
    const binding: ConfirmationBinding = {
      scope,
      snapshotHash: "a".repeat(64),
      readbackPlaybackId: "fixture-readback",
      mediaEpoch: 4,
    };
    const ledger = {
      resolve: async () => {
        throw new Error("fixture ledger HTTP 503");
      },
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await attachCallMedia(ari, gateway, channelId, sessionId);
      vi.setSystemTime(origin);
      await gateway.activateAuthorizedRecording(
        sessionId,
        "fixture-live-authorization",
      );
      const admission = {
        admissionId: "fixture-admission",
        principalId: "fixture-principal",
        epoch: 1,
      };
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "admission",
      );
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "attachment",
      );

      vi.setSystemTime(origin + 1_000);
      await expect(
        continuation.sealConfirmedCheckpoint(
          sessionId,
          ledger,
          "fixture-confirmation-ledger",
          binding,
          1_000,
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toThrow("Trusted confirmation ledger unavailable");
      expect(reads).toBe(0);
      expect(rows.filter((row) => row.kind === "segment")).toHaveLength(0);
    } finally {
      subscription.close();
      gateway.stop();
      vi.useRealTimers();
    }
  });

  it("never attempts a live paired read when the confirmation ledger returns a receipt for a different leg than this exact binding -- rejected before any live capture, not after", async () => {
    const channelId = "chan-live-checkpoint-leg-mismatch";
    const sessionId = `session-${channelId}`;
    const scope = { ...SCOPE, legId: `fixture-leg-${channelId}` };
    const storage = new FakeGcsStorage();
    const store = new ObjectStoreRecorderObjectStore(makeGcsClient(storage));
    const rows: VoiceRecordingContinuationEvent[] = [];
    const journal: RecordingContinuationJournal = {
      read: async () => structuredClone(rows),
      append: async (_id, event) => {
        rows.push(structuredClone(event));
        return event;
      },
    };
    let reads = 0;
    class PairedRecordingAriClient extends DirectionalRecordingAriClient {
      async armPairedRecording() {}

      async readPairedRecording(channelId: string, captureId: string) {
        reads++;
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: 1_000,
          utcStart: START,
          utcEnd: END,
          inbound: new Uint8Array(16_000).fill(17),
          outbound: new Uint8Array(16_000).fill(29),
        };
      }

      async readFinalPairedRecording(
        channelId: string,
        captureId: string,
        endedAt: string,
      ) {
        return {
          carrierChannelId: channelId,
          captureId,
          startMs: 0,
          endMs: 1_000,
          utcStart: START,
          utcEnd: endedAt,
          stasisEndAt: endedAt,
          inbound: new Uint8Array(16_000).fill(17),
          outbound: new Uint8Array(16_000).fill(29),
        };
      }
    }
    const ari = new PairedRecordingAriClient();
    const gateway = makeGateway(ari, undefined, true);
    const source = createPbxRecordingContinuationSource(gateway, journal);
    const continuation = new RecordingContinuation(store, journal, source);
    const subscription = continuation.attach(sessionId, scope);
    const origin = Date.parse(START);
    const binding: ConfirmationBinding = {
      scope,
      snapshotHash: "a".repeat(64),
      readbackPlaybackId: "fixture-readback",
      mediaEpoch: 4,
    };
    const providerWindow = (startMs: number, endMs: number) => ({
      startMs,
      endMs,
      timingSource: "provider" as const,
      timingPrecision: "exact" as const,
    });
    // A fully-formed, otherwise-valid receipt -- but for a different leg
    // (`scope.legId`) than this exact request's own binding. A caller must
    // never accept this as proof for its own leg, even though the ledger
    // resolved something non-null.
    const mismatchedReceipt: RecordedConfirmationReceipt = {
      ...binding,
      scope: { ...scope, legId: "fixture-leg-some-other-call" },
      disclosure: providerWindow(0, 100),
      corrections: [],
      readback: {
        ...providerWindow(150, 500),
        completedEventId: "fixture-played",
        outcome: "completed",
        completionSource: "provider_playback",
        sequence: 10,
      },
      confirmation: {
        method: "speech",
        eventId: "fixture-affirmed",
        readbackPlaybackId: binding.readbackPlaybackId,
        snapshotHash: binding.snapshotHash,
        mediaEpoch: binding.mediaEpoch,
        sequence: 11,
        affirmation: providerWindow(520, 680),
      },
    };
    const ledger = { resolve: async () => structuredClone(mismatchedReceipt) };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await attachCallMedia(ari, gateway, channelId, sessionId);
      vi.setSystemTime(origin);
      await gateway.activateAuthorizedRecording(
        sessionId,
        "fixture-live-authorization",
      );
      const admission = {
        admissionId: "fixture-admission",
        principalId: "fixture-principal",
        epoch: 1,
      };
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "admission",
      );
      await continuation.recordAdmission(
        sessionId,
        scope,
        admission,
        "attachment",
      );

      vi.setSystemTime(origin + 1_000);
      await expect(
        continuation.sealConfirmedCheckpoint(
          sessionId,
          ledger,
          "fixture-confirmation-ledger",
          binding,
          1_000,
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toThrow("Confirmation scope mismatch");
      expect(reads).toBe(0);
      expect(rows.filter((row) => row.kind === "segment")).toHaveLength(0);
    } finally {
      subscription.close();
      gateway.stop();
      vi.useRealTimers();
    }
  });

  it("seals both directions and closes once both ARI recordings genuinely finish and the call ends -- fork/closed activate for real, ingress rejects any other scope or credential", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-1";
    ari.storedFiles.set(
      `rec-in-${sessionId}`,
      recordingWav(30_000, [1, 2, 3, 4]),
    );
    ari.storedFiles.set(
      `rec-out-${sessionId}`,
      recordingWav(28_000, [5, 6, 7, 8, 9]),
    );
    const gateway = makeGateway(ari);
    const source = createPbxRecordingContinuationSource(gateway);
    const fork = vi.fn();
    const checkpoint = vi.fn();
    const closed = vi.fn();
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-dir-1",
      recordingId: "recording-dir-1",
      legId: "leg-dir-1",
    };
    const handle = source.subscribe(sessionId, scope, {
      fork,
      checkpoint,
      closed,
    });

    await admitAndAttach(ari, gateway, "chan-dir-1", sessionId);

    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        `channel:snoop-in-${sessionId}`,
        30,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(1));
    expect(closed).not.toHaveBeenCalled();

    const firstForkCall = fork.mock.calls[0]![0] as {
      credential: string;
      input: {
        channel: string;
        bytes: Uint8Array;
        endMs: number;
        utcStart: string;
      };
    };
    expect(firstForkCall.input.channel).toBe("inbound");
    expect(firstForkCall.input.endMs).toBe(30_000);
    expect(firstForkCall.input.bytes).toHaveLength(480_044);
    expect([...firstForkCall.input.bytes.subarray(44, 48)]).toEqual([
      1, 2, 3, 4,
    ]);

    // ingress.authorize must accept this exact, genuinely-minted credential
    // for its own exact scope/channel, and reject it for any other scope.
    await expect(
      source.ingress.authorize(firstForkCall.credential, scope),
    ).resolves.toEqual({ source: "recording_fork", channels: ["inbound"] });
    await expect(
      source.ingress.authorize(firstForkCall.credential, {
        ...scope,
        recordingId: "wrong-recording",
      }),
    ).rejects.toThrow(RecordingEvidenceError);
    // An entirely unknown credential remains rejected, exactly as before.
    await expect(
      source.ingress.authorize("forged-credential", scope),
    ).rejects.toThrow(RecordingEvidenceError);

    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-out-${sessionId}`,
        `channel:snoop-out-${sessionId}`,
        28,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(2));
    // Both directions recorded but the call has not ended yet -- never
    // close early just because recording happens to finish first.
    expect(closed).not.toHaveBeenCalled();

    // The real ARI-confirmed call end -- `StasisEnd`, not the soft
    // `ChannelHangupRequest` pre-signal -- is what a trusted recording
    // closure is gated on (see the dedicated fail-closed fixture below for
    // why `ChannelHangupRequest` alone is never trusted for this).
    await gateway.controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: "chan-dir-1", name: "PJSIP/carrier-trunk-chan-dir-1" },
      timestamp: new Date(
        Date.parse(firstForkCall.input.utcStart) + 28_000,
      ).toISOString(),
    });

    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    const closureCredential = closed.mock.calls[0]![0] as string;
    // Both directions cover the carrier end, including the shorter track.
    await expect(
      source.closure.resolve(closureCredential, scope),
    ).resolves.toEqual({
      closedEventId: "closure:outbound",
      endedAt: expect.any(String),
      endMs: 28_000,
      checkpointRefs: [],
    });
    await expect(
      source.closure.resolve(closureCredential, {
        ...scope,
        legId: "other-leg",
      }),
    ).resolves.toBeNull();

    handle.close();
    // Every credential this subscription minted is discarded on close --
    // never usable for a different, later call that happens to reuse them.
    await expect(
      source.ingress.authorize(firstForkCall.credential, scope),
    ).rejects.toThrow(RecordingEvidenceError);
    await expect(
      source.closure.resolve(closureCredential, scope),
    ).resolves.toBeNull();
  });

  it("measures the stored PCM and rejects a truncated WAV, instead of trusting the ARI envelope's own self-reported duration", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-wav";
    ari.storedFiles.set(`rec-in-${sessionId}`, recordingWav(500));
    // Declares the same RIFF/data-size header as a genuine 500ms
    // recording, but is missing its last 2 bytes (one PCM frame) -- a
    // lost/truncated write, or a tap that stopped mid-sample. The ARI
    // envelope's own `duration` field could still claim a full 500ms (or
    // more) for either; only measuring the actual stored bytes catches
    // this.
    ari.storedFiles.set(
      `rec-out-${sessionId}`,
      recordingWav(500).subarray(0, -2),
    );
    const gateway = makeGateway(ari);
    const ready = vi.fn();
    const failed = vi.fn();
    gateway.on("call.recording_segment_ready", ready);
    gateway.on("call.recording_segment_failed", failed);

    await admitAndAttach(ari, gateway, "chan-dir-wav", sessionId);
    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        `channel:snoop-in-${sessionId}`,
        5,
      ),
    );
    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-out-${sessionId}`,
        `channel:snoop-out-${sessionId}`,
        5,
      ),
    );

    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "in", durationMs: 500 }),
    );
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "out",
        reason: "invalid_recording_wav",
      }),
    );
  });

  it("never closes when only one direction's recording ever finishes, even after the call ends -- missing-track fails closed", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-2";
    ari.storedFiles.set(`rec-in-${sessionId}`, recordingWav(10_000, [1, 2, 3]));
    const gateway = makeGateway(ari);
    const source = createPbxRecordingContinuationSource(gateway);
    const fork = vi.fn();
    const closed = vi.fn();
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-dir-2",
      recordingId: "recording-dir-2",
      legId: "leg-dir-2",
    };
    const handle = source.subscribe(sessionId, scope, {
      fork,
      checkpoint: vi.fn(),
      closed,
    });

    await admitAndAttach(ari, gateway, "chan-dir-2", sessionId);

    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        `channel:snoop-in-${sessionId}`,
        10,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(1));

    // The outbound direction never finishes (e.g. ARI never delivers its
    // RecordingFinished at all) -- simulated here as simply never
    // delivering that event.
    await gateway.controller.handleEvent({
      type: "ChannelHangupRequest",
      application: "drts-voice",
      channel: { id: "chan-dir-2", name: "PJSIP/carrier-trunk-chan-dir-2" },
    });

    expect(closed).not.toHaveBeenCalled();
    handle.close();
  });

  it("fails closed -- never mints a closure -- when the real ARI-confirmed call end (the hangup's own envelope timestamp) arrives well after both directional recordings' own reported duration, so a short recording is never treated as covering the whole call", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-trunc";
    ari.storedFiles.set(`rec-in-${sessionId}`, recordingWav(1_000, [1]));
    ari.storedFiles.set(`rec-out-${sessionId}`, recordingWav(1_000, [2]));
    const gateway = makeGateway(ari);
    const source = createPbxRecordingContinuationSource(gateway);
    const fork = vi.fn();
    const closed = vi.fn();
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-dir-trunc",
      recordingId: "recording-dir-trunc",
      legId: "leg-dir-trunc",
    };
    const handle = source.subscribe(sessionId, scope, {
      fork,
      checkpoint: vi.fn(),
      closed,
    });

    const armedAt = Date.now();
    await admitAndAttach(ari, gateway, "chan-dir-trunc", sessionId);

    // Both directions genuinely finish -- authenticated name+target_uri,
    // real stored bytes fetched -- but only cover the call's first
    // second (e.g. a snoop tap that silently stopped producing audio
    // while the real call kept going).
    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        `channel:snoop-in-${sessionId}`,
        1,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(1));
    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-out-${sessionId}`,
        `channel:snoop-out-${sessionId}`,
        1,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(2));
    expect(closed).not.toHaveBeenCalled();

    // The real StasisEnd's own ARI timestamp lands 5 real seconds after
    // recording was armed -- far beyond either direction's own reported
    // 1s duration, and well past the tolerance for Asterisk's own
    // whole-second rounding plus ARI stop round-trip.
    await gateway.controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: {
        id: "chan-dir-trunc",
        name: "PJSIP/carrier-trunk-chan-dir-trunc",
      },
      timestamp: new Date(armedAt + 5_000).toISOString(),
    });

    // No closure is ever minted for this call: a 1s recording never
    // stands in for a 5s call just because both directions agree with
    // each other.
    expect(closed).not.toHaveBeenCalled();
    await expect(
      source.closure.resolve("any-credential", scope),
    ).resolves.toBeNull();
    handle.close();
  });

  it("uses the carrier end as the boundary when both stored tracks cover it", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-tol";
    ari.storedFiles.set(`rec-in-${sessionId}`, recordingWav(1_000, [1]));
    ari.storedFiles.set(`rec-out-${sessionId}`, recordingWav(1_000, [2]));
    const gateway = makeGateway(ari);
    const source = createPbxRecordingContinuationSource(gateway);
    const fork = vi.fn();
    const closed = vi.fn();
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-dir-tol",
      recordingId: "recording-dir-tol",
      legId: "leg-dir-tol",
    };
    const handle = source.subscribe(sessionId, scope, {
      fork,
      checkpoint: vi.fn(),
      closed,
    });

    await admitAndAttach(ari, gateway, "chan-dir-tol", sessionId);

    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        `channel:snoop-in-${sessionId}`,
        1,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(1));
    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-out-${sessionId}`,
        `channel:snoop-out-${sessionId}`,
        1,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(2));

    const recordingStart = Date.parse(fork.mock.calls[0]![0].input.utcStart);
    const endedAt = new Date(recordingStart + 900).toISOString();
    await gateway.controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: {
        id: "chan-dir-tol",
        name: "PJSIP/carrier-trunk-chan-dir-tol",
      },
      timestamp: endedAt,
    });

    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    const closureCredential = closed.mock.calls[0]![0] as string;
    await expect(
      source.closure.resolve(closureCredential, scope),
    ).resolves.toEqual({
      closedEventId: "closure:inbound",
      endedAt,
      endMs: 900,
      checkpointRefs: [],
    });
    handle.close();
  });

  it.each([
    { carrierEndMs: 1_000, closes: true },
    { carrierEndMs: 2_000, closes: false },
    { carrierEndMs: 5_000, closes: false },
  ])(
    "requires a late carrier StasisEnd and rejects a missing recording tail ($carrierEndMs ms)",
    async ({ carrierEndMs, closes }) => {
      const ari = new DirectionalRecordingAriClient();
      const sessionId = "session-chan-dir-soft";
      ari.storedFiles.set(`rec-in-${sessionId}`, recordingWav(1_000, [1]));
      ari.storedFiles.set(`rec-out-${sessionId}`, recordingWav(1_000, [2]));
      const gateway = makeGateway(ari);
      const source = createPbxRecordingContinuationSource(gateway);
      const fork = vi.fn();
      const closed = vi.fn();
      const scope: RecordingScope = {
        brandId: "fixture-brand",
        callId: "call-dir-soft",
        recordingId: "recording-dir-soft",
        legId: "leg-dir-soft",
      };
      const handle = source.subscribe(sessionId, scope, {
        fork,
        checkpoint: vi.fn(),
        closed,
      });

      await admitAndAttach(ari, gateway, "chan-dir-soft", sessionId);

      await gateway.controller.handleEvent(
        recordingFinishedEvent(
          `rec-in-${sessionId}`,
          `channel:snoop-in-${sessionId}`,
          1,
        ),
      );
      await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(1));
      await gateway.controller.handleEvent(
        recordingFinishedEvent(
          `rec-out-${sessionId}`,
          `channel:snoop-out-${sessionId}`,
          1,
        ),
      );
      await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(2));

      const recordingStart = Date.parse(fork.mock.calls[0]![0].input.utcStart);
      await gateway.controller.handleEvent({
        type: "ChannelHangupRequest",
        application: "drts-voice",
        channel: {
          id: "chan-dir-soft",
          name: "PJSIP/carrier-trunk-chan-dir-soft",
        },
        timestamp: new Date(recordingStart + 1_000).toISOString(),
      });
      expect(closed).not.toHaveBeenCalled();

      await gateway.controller.handleEvent({
        type: "StasisEnd",
        application: "drts-voice",
        channel: {
          id: "chan-dir-soft",
          name: "PJSIP/carrier-trunk-chan-dir-soft",
        },
        timestamp: new Date(recordingStart + carrierEndMs).toISOString(),
      });

      if (closes) {
        await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
      } else {
        expect(closed).not.toHaveBeenCalled();
      }
      handle.close();
    },
  );

  it("never seals a fork for a RecordingFinished whose target_uri does not match the snoop channel this controller itself created (wrong-scope/spoofed completion)", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-3";
    ari.storedFiles.set(`rec-in-${sessionId}`, Uint8Array.of(9, 9, 9));
    const gateway = makeGateway(ari);
    const source = createPbxRecordingContinuationSource(gateway);
    const fork = vi.fn();
    const failed = vi.fn();
    gateway.on("call.recording_segment_failed", failed);
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-dir-3",
      recordingId: "recording-dir-3",
      legId: "leg-dir-3",
    };
    const handle = source.subscribe(sessionId, scope, {
      fork,
      checkpoint: vi.fn(),
      closed: vi.fn(),
    });

    await admitAndAttach(ari, gateway, "chan-dir-3", sessionId);

    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        "channel:some-unrelated-foreign-channel",
        10,
      ),
    );

    expect(fork).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(failed.mock.calls[0]![0]).toMatchObject({
      reason: "recording_target_uri_mismatch",
    });
    handle.close();
  });

  it("never seals a fork for a RecordingFailed completion, and a replayed duplicate RecordingFinished for an already-sealed direction is ignored rather than re-forked", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-4";
    ari.storedFiles.set(`rec-in-${sessionId}`, recordingWav(12_000, [4, 4, 4]));
    const gateway = makeGateway(ari);
    const source = createPbxRecordingContinuationSource(gateway);
    const fork = vi.fn();
    const scope: RecordingScope = {
      brandId: "fixture-brand",
      callId: "call-dir-4",
      recordingId: "recording-dir-4",
      legId: "leg-dir-4",
    };
    const handle = source.subscribe(sessionId, scope, {
      fork,
      checkpoint: vi.fn(),
      closed: vi.fn(),
    });

    await admitAndAttach(ari, gateway, "chan-dir-4", sessionId);

    await gateway.controller.handleEvent(
      recordingFailedEvent(
        `rec-out-${sessionId}`,
        `channel:snoop-out-${sessionId}`,
      ),
    );
    expect(fork).not.toHaveBeenCalled();

    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        `channel:snoop-in-${sessionId}`,
        12,
      ),
    );
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(1));

    // A replayed duplicate of the exact same completion (same name) is
    // ignored outright by `StasisCallController` itself (the name was
    // already consumed), so it never even reaches this source a second
    // time -- fork stays called exactly once.
    await gateway.controller.handleEvent(
      recordingFinishedEvent(
        `rec-in-${sessionId}`,
        `channel:snoop-in-${sessionId}`,
        12,
      ),
    );
    expect(fork).toHaveBeenCalledTimes(1);
    handle.close();
  });

  it.each([false, true])(
    "continues the call without taps for policy eligibility %s and no recording grant",
    async (recordingEligible) => {
      const ari = new DirectionalRecordingAriClient();
      const sessionId = "session-chan-dir-ineligible";
      const carrierLegId = "fixture-no-grant-leg";
      const noopSocketFactory = () => ({
        send: () => {},
        close: () => {},
        addEventListener: () => {},
      });
      const admissionPort: PbxAdmissionPort = {
        admitCall: async () => ({
          sessionId,
          callAuthorityToken: "ordinary-admission-token",
          carrierLegId,
          lineCapability: FIXTURE_LINE_CAPABILITY,
          recordingEligible,
        }),
      };
      const attachRecording = vi.fn(async () => undefined);
      const gateway = new PbxGateway(
        {
          ...CONTROLLER_OPTIONS,
          ariHttpBaseUrl: "http://fixture-ari.invalid",
          ariWsBaseUrl: "ws://fixture-ari.invalid",
          ariUsername: "fixture-user",
          ariPassword: "fixture-pass",
        },
        ari,
        admissionPort,
        noopSocketFactory,
        noopSocketFactory,
        attachRecording,
      );
      const notEligible = vi.fn();
      const attached = vi.fn();
      gateway.on("call.recording_not_eligible", notEligible);
      gateway.on("call.media_attached", attached);

      await gateway.controller.handleEvent(
        inboundStasisStart("chan-dir-ineligible", "0288001000", "0912345678"),
      );
      await vi.waitFor(() => {
        expect(ari.calls).toContain(`createExternalMedia:${sessionId}:ulaw`);
      });
      await gateway.controller.handleEvent({
        type: "StasisStart",
        application: "drts-voice",
        args: [sessionId],
        channel: { id: "em-dir-1", name: "WebSocket/conn-dir-1/1" },
      });

      expect(attached).toHaveBeenCalledWith({
        channelId: "chan-dir-ineligible",
        sessionId,
        carrierLegId,
      });
      expect(notEligible).toHaveBeenCalledTimes(recordingEligible ? 0 : 1);
      expect(attachRecording).not.toHaveBeenCalled();
      expect(ari.calls.some((c) => c.startsWith("snoop:"))).toBe(false);
      expect(ari.calls.some((c) => c.startsWith("record:"))).toBe(false);
    },
  );

  it.each(["ready", "hangup", "wrong-leg"] as const)(
    "redeems the durable consent response on the same connected carrier leg once (%s)",
    async (outcome) => {
      const ari = new DirectionalRecordingAriClient();
      const channelId = "chan-dir-consent";
      const sessionId = `session-${channelId}`;
      const legId = `fixture-leg-${channelId}`;
      const grant = "fixture-recording-authority";
      const activation: Promise<void>[] = [];
      const resume = deferred<void>();
      const recordAdmission = vi.fn<RecordingContinuation["recordAdmission"]>(
        async () => {},
      );
      const attach = vi.fn(() => ({ close() {} }));
      let responseSequence = 0;
      const client = new VoiceApiClient(
        {
          baseUrl: "https://fixture-api.invalid",
          fetchImpl: async (url) => {
            if (url.toString().endsWith("/pbx/call-authority/verify")) {
              await resume.promise;
              return Response.json({
                data: {
                  claims: {
                    principalId: "recorder-workload",
                    sessionId,
                    epoch: 1,
                    scope: {
                      brandId: "brand",
                      callId: "call",
                      recordingId: "fixture-recording",
                      legId: outcome === "wrong-leg" ? "foreign-leg" : legId,
                    },
                  },
                },
              });
            }
            expect(url.toString()).toMatch(/\/pbx-recording-events$/);
            return Response.json({
              data: {
                gap: false,
                appliedThroughSequence: responseSequence,
                session: { voiceSessionId: sessionId },
                recordingAuthorityToken: grant,
              },
            });
          },
          onPbxRecordingAuthority: (session, token, signal) => {
            expect(token).toBe(grant);
            const armed = gateway.activateAuthorizedRecording(
              session,
              token,
              signal,
            );
            activation.push(armed);
            return armed;
          },
        },
        { getToken: async () => "fixture-workload-token" },
      );
      const verifier = new PbxCallAuthorityVerifier((token, op) =>
        client.verifyPbxCallAuthority(token, op),
      );
      const gateway = makeGateway(ari, (session, leg, token, isCurrent) =>
        attachAuthorizedPbxRecording(
          verifier,
          { recordAdmission, attach },
          session,
          leg,
          token,
          isCurrent,
        ),
      );
      await attachCallMedia(ari, gateway, channelId, sessionId);
      expect(ari.calls.filter((c) => c.startsWith("snoop:"))).toEqual([]);

      const command = {
        sourceEventId: "fixture-consent-event",
        occurredAt: "2026-12-02T12:00:00.000Z",
        sequence: 2,
        mediaEpoch: 0,
        eventType: "recording_consent_received",
      };
      await client.recordPbxRecordingEvidence(
        sessionId,
        "fixture-capability",
        command,
      );
      expect(activation).toHaveLength(0);

      responseSequence = 2;
      let openingReleased = false;
      const opening = client
        .recordPbxRecordingEvidence(sessionId, "fixture-capability", command)
        .then(() => {
          openingReleased = true;
        });
      await vi.waitFor(() => expect(activation).toHaveLength(1));
      await client.recordPbxRecordingEvidence(
        sessionId,
        "fixture-capability",
        command,
      );
      expect(activation).toHaveLength(2);
      expect(openingReleased).toBe(false);
      expect(recordAdmission).not.toHaveBeenCalled();
      if (outcome === "hangup") {
        await gateway.controller.handleEvent({
          type: "StasisEnd",
          application: "drts-voice",
          channel: { id: channelId, name: `PJSIP/carrier-trunk-${channelId}` },
        });
      }
      resume.resolve();
      await opening;
      expect(openingReleased).toBe(true);
      const count = outcome === "ready" ? 2 : 0;
      expect(ari.calls.filter((c) => c.startsWith("record:"))).toHaveLength(
        count,
      );
      expect(recordAdmission).toHaveBeenCalledTimes(count);
      if (outcome === "ready") {
        expect(recordAdmission.mock.calls.map((args) => args[3])).toEqual([
          "admission",
          "attachment",
        ]);
        await client.recordPbxRecordingEvidence(
          sessionId,
          "fixture-capability",
          command,
        );
        await Promise.all(activation);
        expect(ari.calls.filter((c) => c.startsWith("record:"))).toHaveLength(
          2,
        );
      }
    },
  );
});

describe("UV-REC-002: ARI paired provider PCM cursor", () => {
  const channelId = "carrier-verified";
  const captureId = "64444444-4444-4444-8444-444444444444";
  const sampleZeroUtc = "2026-12-02T17:00:03.247Z";

  function captureFixture(committedSamples = 160) {
    const raw = new Uint8Array(committedSamples * 4);
    const stereo = new DataView(raw.buffer);
    for (let i = 0; i < committedSamples; i++) {
      stereo.setInt16(i * 4, -900 + i, true);
      stereo.setInt16(i * 4 + 2, 300 + i, true);
    }
    const cursor = {
      captureId,
      carrierChannelId: channelId,
      rateHz: 8000,
      sampleZeroUtc,
      committedSamples,
      prefixSha256: createHash("sha256").update(raw).digest("hex"),
      gapFree: true,
    };
    return { raw, cursor };
  }

  function transport(
    first: Record<string, unknown>,
    bytes: Uint8Array<ArrayBuffer>,
    last = first,
  ) {
    const requests: string[] = [];
    let observations = 0;
    const ari = new AriHttpClient({
      baseUrl: "https://pbx-fixture.invalid",
      ariUsername: "fixture-user",
      ariPassword: "fixture-password",
      fetchImpl: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        requests.push(url.pathname);
        expect(new Headers(init?.headers).get("authorization")).toMatch(
          /^Basic /,
        );
        if (url.pathname === `/ari/recordings/stored/${captureId}/file`)
          return new Response(bytes);
        expect(url.pathname).toBe(`/ari/channels/${channelId}/variable`);
        if (init?.method === "POST") {
          expect([
            "DRTS_RECORDING_CONSENT",
            "DRTS_PAIRED_RECORDING()",
          ]).toContain(url.searchParams.get("variable"));
          expect(url.searchParams.get("value")).toBe(captureId);
          return new Response(null, { status: 204 });
        }
        expect(url.searchParams.get("variable")).toBe(
          "DRTS_PAIRED_RECORDING()",
        );
        return Response.json({
          value: JSON.stringify(observations++ === 0 ? first : last),
        });
      },
    });
    return { ari, requests };
  }

  it("reads both channels of one committed prefix with the PBX's sample origin", async () => {
    const { raw, cursor } = captureFixture();
    const { ari, requests } = transport(cursor, raw);
    const signal = AbortSignal.timeout(1000);
    await ari.armPairedRecording(channelId, captureId, signal);
    const result = await ari.readPairedRecording(channelId, captureId, signal);
    expect(result).toMatchObject({
      captureId,
      carrierChannelId: channelId,
      startMs: 0,
      endMs: 20,
      utcStart: sampleZeroUtc,
      utcEnd: "2026-12-02T17:00:03.267Z",
    });
    expect(result.inbound.readInt16LE(0)).toBe(-900);
    expect(result.outbound.readInt16LE(0)).toBe(300);
    expect(result.inbound.readInt16LE(318)).toBe(-741);
    expect(result.outbound.readInt16LE(318)).toBe(459);
    expect(requests).toEqual([
      `/ari/channels/${channelId}/variable`,
      `/ari/channels/${channelId}/variable`,
      `/ari/channels/${channelId}/variable`,
      `/ari/recordings/stored/${captureId}/file`,
      `/ari/channels/${channelId}/variable`,
    ]);
  });

  it.each([
    { gapFree: false },
    { captureId: "foreign" },
    { carrierChannelId: "another-leg" },
    { committedSamples: 159 },
    { committedSamples: 8000 * 60 * 30 },
    { sampleZeroUtc: "worker-clock" },
  ])(
    "rejects unproven provider cursors before loading audio %j",
    async (patch) => {
      const { raw, cursor } = captureFixture();
      const { ari, requests } = transport({ ...cursor, ...patch }, raw);
      await expect(
        ari.readPairedRecording(
          channelId,
          captureId,
          AbortSignal.timeout(1000),
        ),
      ).rejects.toMatchObject({ status: 409 });
      expect(requests).toHaveLength(1);
    },
  );

  it("rejects truncated and tampered PCM and a changed provider sample origin", async () => {
    const { raw, cursor } = captureFixture();
    const tampered = raw.slice();
    tampered[0] = 42;
    const captures = [
      transport(cursor, raw.subarray(0, 400)),
      transport(cursor, tampered),
      transport(cursor, raw, {
        ...cursor,
        sampleZeroUtc: "2026-12-02T17:00:03.248Z",
      }),
    ];
    for (const { ari } of captures) {
      await expect(
        ari.readPairedRecording(
          channelId,
          captureId,
          AbortSignal.timeout(1000),
        ),
      ).rejects.toMatchObject({ status: 409 });
    }
  });

  function terminalTransport(
    first: Record<string, unknown>,
    bytes: Uint8Array<ArrayBuffer>,
    last = first,
  ) {
    const requests: string[] = [];
    let observations = 0;
    const ari = new AriHttpClient({
      baseUrl: "https://pbx-fixture.invalid",
      ariUsername: "fixture-user",
      ariPassword: "fixture-password",
      fetchImpl: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        requests.push(url.pathname);
        expect(new Headers(init?.headers).get("authorization")).toMatch(
          /^Basic /,
        );
        expect(init?.redirect).toBe("error");
        if (url.pathname === `/ari/recordings/stored/${captureId}-final/file`) {
          return Response.json(observations++ === 0 ? first : last);
        }
        expect(url.pathname).toBe(`/ari/recordings/stored/${captureId}/file`);
        return new Response(bytes);
      },
    });
    return { ari, requests };
  }

  it.each(["allowed", "denied", "aborted"] as const)(
    "scopes the post-consent marker and only then requests arming (%s)",
    async (mode) => {
      const observed: {
        channel: string;
        variable: string | null;
        value: string | null;
      }[] = [];
      const abort = new AbortController();
      const ari = new AriHttpClient({
        baseUrl: "https://pbx-fixture.invalid",
        ariUsername: "fixture-user",
        ariPassword: "fixture-password",
        fetchImpl: async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          expect(init?.method).toBe("POST");
          expect(new Headers(init?.headers).get("authorization")).toMatch(
            /^Basic /,
          );
          observed.push({
            channel: url.pathname,
            variable: url.searchParams.get("variable"),
            value: url.searchParams.get("value"),
          });
          if (mode === "denied") return new Response(null, { status: 403 });
          if (mode === "aborted") abort.abort(new Error("call ended"));
          return new Response(null, { status: 204 });
        },
      });
      const start = ari.armPairedRecording(channelId, captureId, abort.signal);
      const carrier = `/ari/channels/${channelId}/variable`;
      const marker = {
        channel: carrier,
        variable: "DRTS_RECORDING_CONSENT",
        value: captureId,
      };
      if (mode === "allowed") {
        await start;
        expect(observed).toEqual([
          marker,
          {
            channel: carrier,
            variable: "DRTS_PAIRED_RECORDING()",
            value: captureId,
          },
        ]);
      } else {
        await expect(start).rejects.toBeDefined();
        expect(observed).toEqual([marker]);
      }
    },
  );

  it("binds the provider cutoff to a later StasisEnd and preserves the live prefix", async () => {
    const early = captureFixture();
    const later = captureFixture(320);
    const signal = AbortSignal.timeout(1000);
    const live = await transport(
      early.cursor,
      early.raw,
    ).ari.readPairedRecording(channelId, captureId, signal);
    const stasisEndAt = "2026-12-02T17:00:03.303Z";
    const terminalCutoff = { carrierEndSample: 288, stasisEndAt };
    const { ari, requests } = terminalTransport(
      { ...later.cursor, terminal: true, terminalCutoff },
      later.raw,
    );
    const result = await ari.readFinalPairedRecording(
      channelId,
      captureId,
      stasisEndAt,
      signal,
    );
    expect(result).toMatchObject({
      captureId,
      carrierChannelId: channelId,
      startMs: 0,
      endMs: 36,
      utcStart: sampleZeroUtc,
      utcEnd: "2026-12-02T17:00:03.283Z",
      stasisEndAt,
    });
    expect(result.inbound.subarray(0, live.inbound.length)).toEqual(
      live.inbound,
    );
    expect(result.outbound.subarray(0, live.outbound.length)).toEqual(
      live.outbound,
    );
    expect(result.inbound.byteLength).toBe(576);
    expect(result.outbound.byteLength).toBe(576);
    expect(requests).toEqual([
      `/ari/recordings/stored/${captureId}-final/file`,
      `/ari/recordings/stored/${captureId}/file`,
      `/ari/recordings/stored/${captureId}-final/file`,
    ]);
  });

  it("refuses a terminal report that cannot prove the carrier's PCM cutoff", async () => {
    const { raw, cursor } = captureFixture();
    const endedAt = "2026-12-02T17:00:03.287Z";
    const terminalCutoff = { carrierEndSample: 160, stasisEndAt: endedAt };
    const terminal = { ...cursor, terminal: true, terminalCutoff };
    const extra = new Uint8Array(raw.length + 4);
    extra.set(raw);
    const cases = [
      terminalTransport(cursor, raw),
      terminalTransport({ ...cursor, terminal: true }, raw),
      terminalTransport(
        { ...terminal, carrierChannelId: "foreign-carrier" },
        raw,
      ),
      terminalTransport(
        {
          ...terminal,
          terminalCutoff: {
            ...terminalCutoff,
            stasisEndAt: "2026-12-02T17:00:03.246Z",
          },
        },
        raw,
      ),
      terminalTransport(
        {
          ...terminal,
          terminalCutoff: {
            ...terminalCutoff,
            stasisEndAt: "2026-12-02T17:00:03.288Z",
          },
        },
        raw,
      ),
      terminalTransport(
        {
          ...terminal,
          terminalCutoff: { ...terminalCutoff, carrierEndSample: 161 },
        },
        raw,
      ),
      terminalTransport(
        {
          ...terminal,
          terminalCutoff: { ...terminalCutoff, carrierEndSample: 159 },
        },
        raw,
      ),
      terminalTransport(terminal, extra),
      terminalTransport(terminal, raw, {
        ...terminal,
        terminalCutoff: { ...terminalCutoff, carrierEndSample: 152 },
      }),
      terminalTransport(terminal, raw, {
        ...terminal,
        sampleZeroUtc: "2026-12-02T17:00:03.248Z",
      }),
    ];
    for (const { ari } of cases) {
      await expect(
        ari.readFinalPairedRecording(
          channelId,
          captureId,
          endedAt,
          AbortSignal.timeout(1000),
        ),
      ).rejects.toMatchObject({ status: 409 });
    }
    expect(
      cases.slice(0, 7).every(({ requests }) => requests.length === 1),
    ).toBe(true);
  });
});

describe("UV-REC-002: resolveRecordingEligibility (admission-time recording-policy gate)", () => {
  const SCOPE = {
    brandId: "brand-1",
    providerAccountId: "carrier-trunk-1",
    lineBindingId: "lb-1",
  };
  const NOW = new Date("2026-12-02T12:00:00.000Z");
  const VALID_POLICY = {
    enabled: true,
    consentEvidenceRef: "COMPLIANCE-2026-DISCLOSURE-v3",
    disclosureTextVersion: "ivr-disclosure-v2",
    scope: {
      brandIds: ["brand-1"],
      providerAccountIds: ["carrier-trunk-1"],
      lineBindingIds: ["lb-1"],
    },
    effectiveFrom: "2026-11-01T00:00:00.000Z",
    expiresAt: null,
  };

  it("grants recording when the published policy is enabled, carries consent/disclosure evidence, and exactly matches this call's brand/line/provider scope within its effective window", () => {
    expect(resolveRecordingEligibility(VALID_POLICY, SCOPE, NOW)).toEqual({
      eligible: true,
    });
  });

  it("denies as not_configured when the route profile never published a recording policy (the real DEFAULT '{}'::jsonb)", () => {
    expect(resolveRecordingEligibility({}, SCOPE, NOW)).toEqual({
      eligible: false,
      reason: "not_configured",
    });
  });

  it("denies as malformed for a non-object/array policy value", () => {
    expect(resolveRecordingEligibility(null, SCOPE, NOW)).toEqual({
      eligible: false,
      reason: "malformed",
    });
    expect(resolveRecordingEligibility([], SCOPE, NOW)).toEqual({
      eligible: false,
      reason: "malformed",
    });
    expect(resolveRecordingEligibility("enabled", SCOPE, NOW)).toEqual({
      eligible: false,
      reason: "malformed",
    });
  });

  it("denies as disabled when the operator's own published policy explicitly turns recording off", () => {
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, enabled: false },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "disabled" });
  });

  it("denies as malformed when consent/disclosure evidence is missing or empty", () => {
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, consentEvidenceRef: "" },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "malformed" });
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, disclosureTextVersion: undefined },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "malformed" });
  });

  it("denies as scope_mismatch for a policy approved for a different brand, provider trunk, or line binding", () => {
    expect(
      resolveRecordingEligibility(
        {
          ...VALID_POLICY,
          scope: { ...VALID_POLICY.scope, brandIds: ["other-brand"] },
        },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "scope_mismatch" });
    expect(
      resolveRecordingEligibility(
        {
          ...VALID_POLICY,
          scope: { ...VALID_POLICY.scope, providerAccountIds: ["other-trunk"] },
        },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "scope_mismatch" });
    expect(
      resolveRecordingEligibility(
        {
          ...VALID_POLICY,
          scope: { ...VALID_POLICY.scope, lineBindingIds: ["other-line"] },
        },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "scope_mismatch" });
  });

  it("denies as scope_mismatch when the scope allow-lists are absent, empty, or not arrays -- never an implicit wildcard", () => {
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, scope: { ...VALID_POLICY.scope, brandIds: [] } },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "scope_mismatch" });
    expect(
      resolveRecordingEligibility(
        {
          ...VALID_POLICY,
          scope: { ...VALID_POLICY.scope, brandIds: "brand-1" },
        },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "scope_mismatch" });
  });

  it("denies as not_yet_effective when the published policy's own effective window has not opened yet (out-of-order application)", () => {
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, effectiveFrom: "2026-12-03T00:00:00.000Z" },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "not_yet_effective" });
  });

  it("denies as expired once the current time reaches the policy's own expiresAt", () => {
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, expiresAt: "2026-12-02T12:00:00.000Z" },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "expired" });
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, expiresAt: "2026-12-02T12:00:00.001Z" },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: true });
  });

  it("denies as malformed when expiresAt is present but not null and not a parseable date", () => {
    expect(
      resolveRecordingEligibility(
        { ...VALID_POLICY, expiresAt: "not-a-date" },
        SCOPE,
        NOW,
      ),
    ).toEqual({ eligible: false, reason: "malformed" });
  });
});

/**
 * UV-REC-002 review finding `1302-rec-002-normal-worker-entry-gap.json`:
 * `main()` previously only ever constructed `RecordingContinuation` when a
 * TEST injected `options.recordingSource` -- in every real invocation
 * (`options.recordingSource` always `undefined`), `createVoiceRecordingContinuation`
 * returned `undefined` regardless of how the GCS object store or the
 * recording journal were configured. These tests exercise the real
 * `main()` (mocking only `MediaWorkerServer`, `createPbxGatewayFromEnv` and
 * `createVoiceApiClient` -- never `createVoiceRecordingContinuation`,
 * `RecordingContinuation` or `createPbxRecordingContinuationSource`
 * themselves) to prove the construction gate now actually opens.
 */
describe("UV-REC-002: main() wires a real (non-test) RecordingContinuationSource backed by PbxGateway", () => {
  beforeEach(() => {
    mediaWorkerServerConfigs.length = 0;
    pbxGatewayHolder.current = undefined;
    voiceApiClientHolder.current = undefined;
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("VOICE_")) delete process.env[key];
    }
    process.env.VOICE_RECORDING_OBJECT_STORE_PROVIDER = "gcs";
    process.env.VOICE_RECORDING_GCS_BUCKET = "fixture-private-recording";
  });

  async function runMainIsolated(): Promise<void> {
    const priorSigterm = process.listeners("SIGTERM");
    const priorSigint = process.listeners("SIGINT");
    try {
      const { main } =
        await import("../../../apps/voice-media-worker/src/server");
      await main();
    } finally {
      for (const name of ["SIGTERM", "SIGINT"] as const) {
        const prior = name === "SIGTERM" ? priorSigterm : priorSigint;
        for (const listener of process.listeners(name)) {
          if (!prior.includes(listener)) process.removeListener(name, listener);
        }
      }
    }
  }

  it("constructs a real RecordingContinuation once GCS storage, the recording journal, and a PbxGateway are all configured", async () => {
    pbxGatewayHolder.current = createFixturePbxGateway();
    voiceApiClientHolder.current = {
      appendRecordingEvent: async (_id: string, event: unknown) => ({ event }),
      getRecordingEvents: async () => ({ events: [] }),
    };

    await runMainIsolated();

    expect(mediaWorkerServerConfigs).toHaveLength(1);
    expect(
      (mediaWorkerServerConfigs[0] as { recordingContinuation?: unknown })
        .recordingContinuation,
    ).toBeDefined();
  });

  it("keeps the gateway open until the drain configured by main settles", async () => {
    const pending = deferred<boolean>();
    const gateway = Object.assign(createFixturePbxGateway(), {
      drain: vi.fn(() => pending.promise),
      stop: vi.fn(),
    });
    pbxGatewayHolder.current = gateway;
    await runMainIsolated();

    const config = mediaWorkerServerConfigs[0] as {
      drainPbx: (timeout: number) => Promise<boolean>;
    };
    const draining = config.drainPbx(250);
    expect(gateway.drain).toHaveBeenCalledWith(250, expect.any(Function));
    expect(gateway.stop).not.toHaveBeenCalled();
    pending.resolve(true);
    await expect(draining).resolves.toBe(true);
    expect(gateway.stop).toHaveBeenCalledOnce();
  });

  it("still returns no RecordingContinuation when no PbxGateway is configured, even with GCS storage and the journal both present", async () => {
    pbxGatewayHolder.current = undefined;
    voiceApiClientHolder.current = {
      appendRecordingEvent: async (_id: string, event: unknown) => ({ event }),
      getRecordingEvents: async () => ({ events: [] }),
    };

    await runMainIsolated();

    expect(mediaWorkerServerConfigs).toHaveLength(1);
    expect(
      (mediaWorkerServerConfigs[0] as { recordingContinuation?: unknown })
        .recordingContinuation,
    ).toBeUndefined();
  });

  it("still returns no RecordingContinuation when the recording journal is unavailable (no voiceApiClient), even with GCS storage and a PbxGateway both present", async () => {
    pbxGatewayHolder.current = createFixturePbxGateway();
    voiceApiClientHolder.current = undefined;

    await runMainIsolated();

    expect(mediaWorkerServerConfigs).toHaveLength(1);
    expect(
      (mediaWorkerServerConfigs[0] as { recordingContinuation?: unknown })
        .recordingContinuation,
    ).toBeUndefined();
  });
});

/**
 * UV-REC-002: `appendRecordingContinuation`'s "closure" branch now cross-
 * checks the trusted closure event's own `checkpointRefs` against this
 * recording's own API-recorded `checkpoint` events, read inside the SAME
 * `SELECT ... FOR UPDATE` locked transaction that enqueues
 * `finalize_recording` -- a closure can never claim an index that omits a
 * checkpoint this call's own history already holds, or invents one that
 * was never recorded, and the check and the enqueue happen atomically so
 * nothing can slip in between the index being read and the closure being
 * durably recorded (prior to this, any claimed `checkpointRefs` was
 * accepted verbatim). Drives the real `VoiceBookingRepository` against a
 * synthetic `pg`-shaped transport that implements the actual lock/read/
 * insert SQL this repository issues, not a stub of the business rule
 * itself -- see `.local/supervisor-monitor-20261202/1524-rec-002-atomic-
 * closure-checkpoint-index-replay.json` for the isolated before/after
 * replay this was verified against prior to landing in-tree.
 */
describe("UV-REC-002: VoiceBookingRepository.appendRecordingContinuation enforces the trusted closure's checkpoint index", () => {
  const voiceSessionId = "session-closure-index-1";
  const scope = {
    brandId: "fixture-brand",
    callId: "call-closure-index-1",
    recordingId: "recording-closure-index-1",
    legId: "leg-closure-index-1",
  };
  const peerScope = {
    ...scope,
    recordingId: "recording-closure-index-peer",
    legId: "leg-closure-index-peer",
  };
  const stamp = "2026-12-02T15:21:01.000Z";
  const manifest = (id: string) => ({
    objectKey: `fixture/${id}`,
    objectVersion: id,
    checksum: "a".repeat(64),
    byteLength: 32,
    durableAt: stamp,
  });
  const checkpointEvent = (id: string, eventScope = scope) => ({
    kind: "checkpoint" as const,
    scope: eventScope,
    eventKey: `checkpoint:${id}`,
    payload: manifest(id),
  });
  const closureEvent = (
    checkpointRefs: Array<ReturnType<typeof manifest>>,
  ) => ({
    kind: "closure" as const,
    scope,
    eventKey: "closure",
    payload: {
      closedEventId: "fixture-carrier-ended",
      endedAt: stamp,
      endMs: 1000,
      checkpointRefs,
    },
  });

  /** Mirrors `withTransaction`'s real `BEGIN`/`COMMIT`/`ROLLBACK` semantics
   * (`voice-booking.repository.ts`'s own `withTransaction`) -- mutations
   * made by `INSERT INTO voice.work_item`/`INSERT INTO voice.recording_
   * continuation_event` during the transaction only land in `committed`
   * on `COMMIT`; a thrown error (any rejection) must leave `committed`
   * exactly as it was, the same way a real Postgres `ROLLBACK` would,
   * since the checkpoint-index check now runs after the work-item lookup. */
  function fixture(startingEvents: unknown[]) {
    const committed = {
      rows: structuredClone(startingEvents) as Array<{
        kind: string;
        scope: typeof scope;
        eventKey: string;
      }>,
      work: new Map<string, unknown>(),
    };
    let staged: typeof committed | undefined;
    let rowLockChecked = false;
    const client = {
      release() {},
      async query(raw: string, args: readonly unknown[] = []) {
        const sql = raw.trim();
        if (sql === "BEGIN") {
          staged = {
            rows: [...committed.rows],
            work: new Map(committed.work),
          };
          rowLockChecked = false;
          return { rows: [] };
        }
        if (sql === "COMMIT") {
          if (staged) {
            committed.rows = staged.rows;
            committed.work = staged.work;
          }
          staged = undefined;
          return { rows: [] };
        }
        if (sql === "ROLLBACK") {
          staged = undefined;
          return { rows: [] };
        }
        const state = staged ?? committed;
        if (sql.includes("FROM voice.session") && sql.includes("FOR UPDATE")) {
          rowLockChecked = true;
          return { rows: [{ voice_session_id: voiceSessionId }] };
        }
        if (sql.includes("FROM voice.session")) {
          expect(rowLockChecked).toBe(true);
          return {
            rows: [
              {
                voice_session_id: voiceSessionId,
                call_id: scope.callId,
                resource_scope_id: "fixture-scope",
                route_profile_version: 1,
                lease_epoch: 1,
                session_version: 1,
                created_at: stamp,
                updated_at: stamp,
              },
            ],
          };
        }
        if (sql.includes("FROM voice.resource_scope")) {
          expect(rowLockChecked).toBe(true);
          return {
            rows: [{ scope_id: "fixture-scope", brand_id: scope.brandId }],
          };
        }
        if (
          sql.includes("FROM voice.recording_continuation_event") &&
          sql.includes("ORDER BY")
        ) {
          expect(rowLockChecked).toBe(true);
          return { rows: state.rows.map((payload) => ({ payload })) };
        }
        if (sql.startsWith("INSERT INTO voice.work_item")) {
          expect(rowLockChecked).toBe(true);
          state.work.set(args[1] as string, {
            voice_session_id: args[0],
            work_type: "finalize_recording",
            payload_ref: args[2],
          });
          return { rows: [] };
        }
        if (sql.includes("FROM voice.work_item"))
          return { rows: [state.work.get(args[0] as string)] };
        if (sql.startsWith("INSERT INTO voice.recording_continuation_event")) {
          expect(rowLockChecked).toBe(true);
          const payload = JSON.parse(args[5] as string);
          state.rows.push(payload);
          return { rows: [{ payload }] };
        }
        throw new Error(`Unexpected SQL in fixture: ${sql.split("\n")[0]}`);
      },
    };
    const repository = new VoiceBookingRepository({
      isEnabled: () => true,
      async connect() {
        return client;
      },
    } as never);
    return { repository, committed };
  }

  async function replay(
    startingEvents: unknown[],
    advertisedRefs: Array<ReturnType<typeof manifest>>,
  ) {
    const { repository, committed } = fixture(startingEvents);
    try {
      const result = await repository.appendRecordingContinuation(
        voiceSessionId,
        closureEvent(advertisedRefs),
      );
      return {
        accepted: true as const,
        refs: (
          result.payload as { checkpointRefs: Array<{ objectVersion: string }> }
        ).checkpointRefs.map((ref) => ref.objectVersion),
        queuedFinalize: committed.work.size,
        recordedClosure: committed.rows.some((e) => e.kind === "closure"),
      };
    } catch (error) {
      return {
        accepted: false as const,
        reason: (error as Error).message,
        queuedFinalize: committed.work.size,
        recordedClosure: committed.rows.some((e) => e.kind === "closure"),
      };
    }
  }

  it("rejects a closure that omits a checkpoint this call's own history already recorded, and never enqueues finalize for it", async () => {
    const result = await replay(
      [checkpointEvent("one"), checkpointEvent("two")],
      [manifest("one")],
    );
    expect(result).toMatchObject({
      accepted: false,
      reason: "voice_recording_closure_checkpoint_index_changed",
      queuedFinalize: 0,
      recordedClosure: false,
    });
  });

  it("accepts a closure whose checkpointRefs exactly match this recording's own recorded checkpoint history, in order, and enqueues exactly one finalize", async () => {
    const result = await replay(
      [checkpointEvent("one"), checkpointEvent("two")],
      [manifest("one"), manifest("two")],
    );
    expect(result).toMatchObject({
      accepted: true,
      refs: ["one", "two"],
      queuedFinalize: 1,
      recordedClosure: true,
    });
  });

  it("rejects a closure claiming an empty index when this call's own history already recorded a checkpoint", async () => {
    const result = await replay([checkpointEvent("one")], []);
    expect(result).toMatchObject({
      accepted: false,
      reason: "voice_recording_closure_checkpoint_index_changed",
      queuedFinalize: 0,
      recordedClosure: false,
    });
  });

  it("never lets a different recording's checkpoint pollute this recording's own closure index", async () => {
    const result = await replay([checkpointEvent("peer", peerScope)], []);
    expect(result).toMatchObject({
      accepted: true,
      refs: [],
      queuedFinalize: 1,
      recordedClosure: true,
    });
  });

  it("rejects a closure that invents a checkpoint reference this call's own history never recorded", async () => {
    const result = await replay([], [manifest("missing")]);
    expect(result).toMatchObject({
      accepted: false,
      reason: "voice_recording_closure_checkpoint_index_changed",
      queuedFinalize: 0,
      recordedClosure: false,
    });
  });
});

/**
 * UV-REC-002: `PbxGateway.capturePlaybackFence`/`awaitPlaybackBoundary`
 * wire the pinned Asterisk `START_MEDIA_BUFFERING`/`STOP_MEDIA_BUFFERING`/
 * `MEDIA_BUFFERING_COMPLETED` vendor acknowledgment (chan_websocket.c, same pinned 22.12.0
 * tag `external-media-protocol.ts` already cites) into a real per-leg
 * fence/boundary primitive: capturing a fence before queuing readback
 * audio, then awaiting the boundary only resolves for THIS leg's own
 * connection/generation and THIS exact marker id Asterisk echoes back --
 * any audio loss (XOFF overflow eviction), explicit `flush()`, transport
 * detach, or stale/foreign fence invalidates it instead of resolving.
 * This is a PBX dequeue receipt proving Asterisk's own playback queue for
 * this leg drained -- it is NOT proof the carrier delivered the audio or
 * that the passenger heard it; a caller wiring this into an actual
 * consent/readback flow still must combine it with the persisted plan/
 * leg/epoch binding, exactly as `ConfirmedRecordingManifests`'s own
 * playback-boundary checks above do for the already-confirmed case. Drives
 * a real `PbxGateway`/`StasisCallController`/`ExternalMediaSocket` through
 * the actual ARI/chan_websocket entry points (admission, bridge, External
 * Media `StasisStart`, and the real wire-format `MEDIA_START`/
 * `MEDIA_BUFFERING_COMPLETED` text frames), not a stub of the fence logic
 * itself -- see `.local/supervisor-monitor-20261202/1538-rec-002-fcf3248-
 * pbx-marker-transport-replay.json` for the isolated replay this was
 * verified against prior to landing in-tree.
 */
describe("UV-REC-002: PbxGateway capturePlaybackFence/awaitPlaybackBoundary prove a PBX dequeue receipt, not carrier/consent delivery", () => {
  class PlaybackFixtureAriClient extends FakeAriClient {
    async createExternalMediaChannel(
      params: CreateExternalMediaChannelParams,
    ): Promise<AriChannel> {
      this.calls.push(`createExternalMedia:${params.data}:${params.format}`);
      return {
        id: "em-playback-1",
        name: "WebSocket/conn-playback-1/1",
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-playback-1" },
      };
    }
  }

  function fixtureSocket() {
    const handlers = new Map<string, (event: PbxWebSocketEvent) => void>();
    const outgoing: string[] = [];
    const detached: string[] = [];
    const socket: PbxWebSocketLike = {
      send: (frame: string | Uint8Array) => {
        outgoing.push(typeof frame === "string" ? frame : "(audio)");
      },
      close: (_code?: number, reason?: string) => {
        detached.push(reason ?? "");
        handlers.get("close")?.({});
      },
      addEventListener: (name, handler) => {
        handlers.set(name, handler);
      },
    };
    return {
      socket,
      outgoing,
      detached,
      onFrame: (text: string) => handlers.get("message")?.({ data: text }),
    };
  }

  async function fixture() {
    const ari = new PlaybackFixtureAriClient();
    const sessionId = "session-playback-1";
    const { socket, outgoing, detached, onFrame } = fixtureSocket();
    const admissionPort: PbxAdmissionPort = {
      admitCall: async () => ({
        sessionId,
        callAuthorityToken: "token-playback-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      }),
    };
    const gateway = new PbxGateway(
      {
        ...CONTROLLER_OPTIONS,
        ariHttpBaseUrl: "http://fixture-ari.invalid",
        ariWsBaseUrl: "ws://fixture-ari.invalid",
        ariUsername: "fixture-user",
        ariPassword: "fixture-pass",
      },
      ari,
      admissionPort,
      () => socket,
      () => {
        throw new Error(
          "event-stream socket factory should not be used in this fixture",
        );
      },
    );

    await gateway.controller.handleEvent(
      inboundStasisStart("chan-playback-1", "0288001000", "0912345678"),
    );
    await vi.waitFor(() => {
      expect(ari.calls).toContain(`createExternalMedia:${sessionId}:ulaw`);
    });
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: "drts-voice",
      args: [sessionId],
      channel: { id: "em-playback-1", name: "WebSocket/conn-playback-1/1" },
    });
    onFrame(
      "MEDIA_START connection_id:conn-playback-1 channel:WebSocket/conn-playback-1/1 channel_id:1798052089.1 format:ulaw optimal_frame_size:160 ptime:20 passthrough:false unbuffered:false",
    );
    return { gateway, sessionId, socket, outgoing, detached, onFrame };
  }

  function pendingMarker(
    f: Awaited<ReturnType<typeof fixture>>,
    fence: ReturnType<PbxGateway["capturePlaybackFence"]>,
    signal: AbortSignal,
  ) {
    let value:
      | {
          accepted: true;
          receipt: Awaited<ReturnType<PbxGateway["awaitPlaybackBoundary"]>>;
        }
      | { accepted: false; reason: string }
      | undefined;
    const task = f.gateway
      .awaitPlaybackBoundary(f.sessionId, fence, signal)
      .then(
        (receipt) => {
          value = { accepted: true, receipt };
          return value;
        },
        (error: Error) => {
          value = { accepted: false, reason: error.message };
          return value;
        },
      );
    const lastCommand = f.outgoing.at(-1);
    if (!lastCommand)
      throw new Error("expected a STOP_MEDIA_BUFFERING command to be sent");
    return { task, read: () => value, id: lastCommand.split(" ")[1]! };
  }

  function completeIssuedMarker(f: Awaited<ReturnType<typeof fixture>>) {
    const [command, markerId] = f.outgoing.at(-1)?.split(" ") ?? [];
    if (command === "STOP_MEDIA_BUFFERING" && markerId) {
      f.onFrame(`MEDIA_BUFFERING_COMPLETED ${markerId}`);
    }
  }

  it("resolves only for this leg's own marker, and never resolves for an unrelated or replayed id", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.sendAudio(f.sessionId, new Uint8Array(160).fill(1));
    const marker = pendingMarker(f, fence, AbortSignal.timeout(1500));
    expect(f.outgoing).toEqual([
      "(audio)",
      "START_MEDIA_BUFFERING",
      `STOP_MEDIA_BUFFERING ${marker.id}`,
    ]);

    f.onFrame("MEDIA_BUFFERING_COMPLETED 2034c0b5-923c-4c9d-a575-fb2897880332");
    await Promise.resolve();
    expect(marker.read()).toBeUndefined();
    expect(f.detached).toEqual([]);

    f.onFrame(`MEDIA_BUFFERING_COMPLETED ${marker.id}`);
    const good = await marker.task;
    expect(good).toMatchObject({
      accepted: true,
      receipt: {
        sessionId: f.sessionId,
        connectionId: "conn-playback-1",
        markerId: marker.id,
      },
    });

    await expect(
      f.gateway.awaitPlaybackBoundary(
        f.sessionId,
        fence,
        AbortSignal.timeout(1500),
      ),
    ).rejects.toThrow("pbx_playback_fence_stale");
    const nextFence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.sendAudio(f.sessionId, new Uint8Array(160).fill(2));
    const replayed = pendingMarker(f, nextFence, AbortSignal.timeout(1500));
    f.onFrame(`MEDIA_BUFFERING_COMPLETED ${marker.id}`);
    await Promise.resolve();
    expect(replayed.read()).toBeUndefined();
    f.gateway.flush(f.sessionId);
    const afterFlush = await replayed.task;
    expect(afterFlush).toMatchObject({
      accepted: false,
      reason: "pbx_playback_boundary_invalidated",
    });
  });

  it("does not issue a playback marker for an empty playback", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    const result = f.gateway.awaitPlaybackBoundary(
      f.sessionId,
      fence,
      AbortSignal.timeout(1500),
    );
    completeIssuedMarker(f);
    await expect(result).rejects.toThrow("pbx_playback_boundary_audio_missing");
    expect(f.outgoing).toEqual([]);
  });

  it("invalidates playback evidence for a truncated tail after a complete frame", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.sendAudio(f.sessionId, new Uint8Array(160).fill(1));
    f.onFrame("MEDIA_XOFF");
    expect(f.gateway.sendAudio(f.sessionId, Uint8Array.of(1, 2))).toBe(
      "queued",
    );
    f.onFrame("MEDIA_XON");
    const result = f.gateway.awaitPlaybackBoundary(
      f.sessionId,
      fence,
      AbortSignal.timeout(1500),
    );
    completeIssuedMarker(f);
    await expect(result).rejects.toThrow("pbx_playback_fence_stale");
    expect(f.outgoing).toEqual(["(audio)", "(audio)"]);
    expect(f.detached).toEqual([]);
  });

  it("rejects a stale fence from before a flush, and rejects a fence from a different leg's connection", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.flush(f.sessionId);
    const stale = await f.gateway
      .awaitPlaybackBoundary(f.sessionId, fence, AbortSignal.timeout(1500))
      .then(
        () => "unexpected receipt",
        (error: Error) => error.message,
      );
    expect(stale).toMatch(/pbx_playback_fence_stale/);

    const other = await fixture();
    const wrongLeg = await other.gateway
      .awaitPlaybackBoundary(
        other.sessionId,
        { connectionId: "different-connection", generation: 0 },
        AbortSignal.timeout(1500),
      )
      .then(
        () => "unexpected receipt",
        (error: Error) => error.message,
      );
    expect(wrongLeg).toMatch(/pbx_playback_fence_stale/);
  });

  it("rejects the pending boundary immediately when its own abort signal fires", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.sendAudio(f.sessionId, new Uint8Array(160).fill(1));
    const controller = new AbortController();
    const waiting = pendingMarker(f, fence, controller.signal);
    controller.abort();
    const afterAbort = await waiting.task;
    expect(afterAbort).toMatchObject({
      accepted: false,
      reason: "pbx_playback_boundary_aborted",
    });
  });

  it("invalidates the fence once queued audio is actually dropped under sustained MEDIA_XOFF backpressure, before any marker is ever sent", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    let discardedFrames = 0;
    f.onFrame("MEDIA_XOFF");
    for (let i = 0; i < 201; i += 1) {
      expect(
        f.gateway.sendAudio(f.sessionId, Uint8Array.of(1), undefined, () => {
          discardedFrames += 1;
        }),
      ).toBe("queued");
    }
    expect(discardedFrames).toBe(1);
    const rejected = await f.gateway
      .awaitPlaybackBoundary(f.sessionId, fence, AbortSignal.timeout(1500))
      .then(
        () => "unexpected receipt",
        (error: Error) => error.message,
      );
    expect(rejected).toMatch(/pbx_playback_fence_stale/);
    expect(f.outgoing).toEqual([]);
  });

  it("rejects the pending boundary once the transport itself detaches", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.sendAudio(f.sessionId, new Uint8Array(160).fill(1));
    const waiting = pendingMarker(f, fence, AbortSignal.timeout(1500));
    f.socket.close(1000, "fixture-disconnected");
    const afterDetach = await waiting.task;
    expect(afterDetach).toMatchObject({
      accepted: false,
      reason: "pbx_playback_boundary_invalidated",
    });
    // The low-level transport's own close() was invoked with whatever
    // reason this fixture passed -- the real `handleTransportDetach`
    // reason string ("socket_closed") is internal to `ExternalMediaSocket`
    // and surfaces via the gateway's own `media.closed` event instead.
    expect(f.detached).toEqual(["fixture-disconnected"]);
  });
});
describe("UV-REC-002: shared PBX opening and dialogue sequence", () => {
  it("opens the first speech watermark even if consent commits after dialogue restoration reads", async () => {
    const state = {
      voiceSessionId: "sequence-session",
      resourceScopeId: "sequence-scope",
      routeProfileVersion: 1,
      leaseEpoch: 4,
      sessionVersion: 1,
      inputEpoch: 0,
      lastAppliedControlSequence: 0,
      pendingInput: false,
    };
    const events = new Map<number, RecordControlEventCommand>();
    const insertedSpeech: number[] = [];
    const lockedOpening: string[] = [];
    const transaction = {};
    const service = new VoiceSessionService({
      async withTransaction<T>(work: (tx: unknown) => Promise<T>) {
        return work(transaction);
      },
      async findSessionById(_id: string, tx?: unknown, lock = false) {
        if (tx) {
          expect(tx).toBe(transaction);
          expect(lock).toBe(true);
        }
        return { ...state };
      },
      async insertControlEvent(
        command: RecordControlEventCommand,
        tx?: unknown,
      ) {
        if (tx === transaction) lockedOpening.push(command.eventType);
        const existing = events.get(command.sequence);
        if (existing) return { event: existing, deduped: true };
        events.set(command.sequence, command);
        return { event: command, deduped: false };
      },
      async findAppliedMediaEpoch() {
        return events.get(state.lastAppliedControlSequence)?.mediaEpoch ?? null;
      },
      async findControlEventsAfter(
        _id: string,
        epoch: number,
        sequence: number,
        limit = 200,
      ) {
        return [...events.values()]
          .filter(
            (event) => event.sequence > sequence && event.mediaEpoch === epoch,
          )
          .sort((a, b) => a.sequence - b.sequence)
          .slice(0, limit);
      },
      async casUpdateSessionControl(
        _id: string,
        version: number,
        patch: object,
      ) {
        if (version !== state.sessionVersion) return null;
        Object.assign(state, patch);
        state.sessionVersion += 1;
        return { ...state };
      },
    } as unknown as VoiceSessionRepository);
    const opening = {
      voiceSessionId: state.voiceSessionId,
      source: "voice_pbx_recording",
      legId: "fixture-sequence-leg",
      mediaEpoch: 0,
      leaseEpoch: state.leaseEpoch,
      occurredAt: "2026-12-02T16:00:00.000Z",
    };
    await service.recordControlEvent({
      ...opening,
      eventType: "recording_notice_delivered",
      sourceEventId: "opening-notice",
      sequence: 1,
    });
    const client = new VoiceApiClient(
      {
        baseUrl: "https://sequence-fixture.invalid",
        async fetchImpl(input, options) {
          const path = new URL(input.toString()).pathname;
          if (path.endsWith("/capabilities"))
            return Response.json({ data: { token: "fixture-capability" } });
          if (path.endsWith("/dialogue-snapshot")) {
            const oldSnapshot = { ...state };
            await service.recordControlEvent({
              ...opening,
              eventType: "recording_consent_received",
              sourceEventId: "opening-answer",
              sequence: 2,
            });
            return Response.json({
              data: { session: oldSnapshot, snapshot: null },
            });
          }
          expect(path).toMatch(/\/events$/);
          const command = JSON.parse(
            String(options?.body),
          ) as RecordControlEventCommand;
          insertedSpeech.push(command.sequence);
          try {
            return Response.json({
              data: await service.recordControlEvent({
                ...command,
                voiceSessionId: state.voiceSessionId,
                leaseEpoch: opening.leaseEpoch,
              }),
            });
          } catch (error) {
            return Response.json(
              { error: { code: (error as { code?: string }).code } },
              { status: 409 },
            );
          }
        },
      },
      { getToken: async () => "fixture-workload" },
    );
    const coordinator = new VoiceCallTurnCoordinator(
      () => ({
        mode: "fixture",
        profileVersion: "fixture-opening",
        propose: () => {
          throw new Error("speech start does not run a dialogue turn");
        },
      }),
      1_500,
      undefined,
      false,
      client,
    );
    const attachment = coordinator.attach(state.voiceSessionId, { ...state });
    try {
      coordinator.handle(
        attachment,
        {
          type: "speech.started",
          sessionId: state.voiceSessionId,
          mediaEpoch: 0,
          controlSequence: 1,
          occurredAt: "2026-12-02T16:00:06.000Z",
        },
        { currentMediaEpoch: () => 0, speak: async () => {} },
      );
      await vi.waitFor(() => expect(state.lastAppliedControlSequence).toBe(3));
      expect(insertedSpeech).toEqual([2, 3]);
      expect(events.get(3)?.eventType).toBe("speech_start");
      expect(state.inputEpoch).toBe(1);
      expect(lockedOpening).toEqual([
        "recording_notice_delivered",
        "recording_consent_received",
      ]);
      await expect(
        service.recordControlEvent({
          ...events.get(3)!,
          sourceEventId: "reconstructed-speech-after-lost-response",
        }),
      ).resolves.toMatchObject({
        deduped: true,
        gap: false,
        appliedThroughSequence: 3,
      });
      await expect(
        service.recordControlEvent({
          ...opening,
          eventType: "recording_consent_received",
          sourceEventId: "different-pbx-observation",
          sequence: 2,
        }),
      ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
      await expect(
        service.recordControlEvent({
          ...opening,
          eventType: "recording_consent_received",
          sourceEventId: "future-answer",
          sequence: 5,
        }),
      ).resolves.toMatchObject({
        gap: true,
        applied: false,
        appliedThroughSequence: 3,
      });
      expect(events.has(5)).toBe(false);
    } finally {
      coordinator.release(attachment);
    }
  });
});
