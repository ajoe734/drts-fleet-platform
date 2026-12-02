import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { VoiceCapabilityTokenEnvelope } from "@drts/contracts";

import type {
  AriClient,
  CreateExternalMediaChannelParams,
  CreateSnoopChannelParams,
  RecordChannelParams,
} from "../../../apps/voice-media-worker/src/pbx/ari-client";
import type {
  AriChannel,
  AriChannelDtmfReceivedEvent,
  AriChannelVarsetEvent,
} from "../../../apps/voice-media-worker/src/pbx/ari-events";
import {
  StasisCallController,
  type PbxAdmissionPort,
  type PbxCallAdmission,
  type PbxRecordingAttacher,
} from "../../../apps/voice-media-worker/src/pbx/stasis-call-controller";
import { PbxCallAuthorityVerifier } from "../../../apps/voice-media-worker/src/pbx/pbx-call-authority-verifier";
import { attachAuthorizedPbxRecording } from "../../../apps/voice-media-worker/src/server/pbx-recording-attachment";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";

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
import {
  PbxRecordingConsentDriver,
  createRecordingConsentNoticeFromEnv,
  type RecordingConsentNoticeAudio,
} from "../../../apps/voice-media-worker/src/pbx/recording-consent-flow";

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
vi.mock(
  "../../../apps/voice-media-worker/src/pbx/pbx-gateway",
  async () => {
    const actual = await vi.importActual<
      typeof import("../../../apps/voice-media-worker/src/pbx/pbx-gateway")
    >("../../../apps/voice-media-worker/src/pbx/pbx-gateway");
    return {
      ...actual,
      createPbxGatewayFromEnv: () => pbxGatewayHolder.current,
    };
  },
);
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
    for (const env of [{}, { VOICE_RECORDING_OBJECT_STORE_PROVIDER: "disabled" }]) {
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
    const fetchDouble = vi.fn(async (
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
          JSON.stringify({ access_token: FIXTURE_METADATA_TOKEN, expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return storage.fetch(input, init);
    });
    vi.stubGlobal("fetch", fetchDouble);
    try {
      const env = {
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
        VOICE_RECORDING_GCS_BUCKET: "voice-recordings-test",
      };
      const authorizedChannels: readonly ("inbound" | "outbound")[] = ["inbound"];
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

      const continuation = createVoiceRecordingContinuation(env, source, journal);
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
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url);
      expect((init?.headers as Record<string, string>)["Metadata-Flavor"]).toBe(
        "Google",
      );
      return new Response(
        JSON.stringify({ access_token: "token-1", expires_in: 3600 }),
        { status: 200 },
      );
    });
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

describe("UV-REC-002: RecordingContinuation fork/checkpoint/closure/finalize over a real GcsObjectStoreClient", () => {
  function makeHarness() {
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
            ? { endMs: 1000, endedAt: END, closedEventId: "fixture-close-1", checkpointRefs: [] }
            : null;
        },
      },
    };
    const continuation = new RecordingContinuation(store, journal, source);
    const session = "session-fixture";
    const fork = (
      channel: "inbound" | "outbound",
      sample: number,
      legId: string = SCOPE.legId,
    ) =>
      continuation.recordFork(session, SCOPE, "fixture-fork", {
        ...SCOPE,
        legId,
        channel,
        startMs: 0,
        endMs: 1000,
        utcStart: START,
        utcEnd: END,
        bytes: Uint8Array.of(sample, sample + 1, sample + 2, sample + 3),
      });
    const closeWith = (credential: string) =>
      continuation.recordClosure(session, SCOPE, credential);
    const writes = () => storage.calls.filter((call) => call.method === "PUT").length;
    const count = (kind: string) =>
      (rows as { kind: string }[]).filter((event) => event.kind === kind).length;
    return {
      storage,
      continuation,
      session,
      fork,
      closeWith,
      writes,
      count,
      setAuthorizedChannels: (channels: ("inbound" | "outbound")[]) => {
        authorizedChannels = channels;
      },
      setClosureCredential: (credential: string | undefined) => {
        closureCredential = credential;
      },
    };
  }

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
    await expect(h.continuation.finalize(h.session, SCOPE)).resolves.toEqual(final);
    expect(h.writes()).toBe(writesAfterFinalization);

    h.storage.forgeNextReadGeneration("fixture-invalid-generation");
    await expect(h.continuation.finalize(h.session, SCOPE)).rejects.toThrow();
    expect(h.writes()).toBe(writesAfterFinalization);
    expect(h.count("finalized")).toBe(1);
  });

  it("joins the trusted closure's checkpoint index against this call's own API-recorded checkpoints, and rejects a close whose claimed index does not match", async () => {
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
    let closureCheckpointRefs: readonly RecordingManifestRef[] = [];
    const source: RecordingContinuationSource = {
      subscribe: () => ({ close() {} }),
      ingress: {
        authorize: async () => ({ source: "recording_fork", channels: ["inbound", "outbound"] }),
      },
      closure: {
        resolve: async () => ({
          endMs: 1000,
          endedAt: END,
          closedEventId: "fixture-close-1",
          checkpointRefs: closureCheckpointRefs,
        }),
      },
    };
    const continuation = new RecordingContinuation(store, journal, source);
    const session = "session-fixture";
    const inboundSegment = await continuation.recordFork(session, SCOPE, "fixture-fork", {
      ...SCOPE,
      channel: "inbound",
      startMs: 0,
      endMs: 1000,
      utcStart: START,
      utcEnd: END,
      bytes: Uint8Array.of(1, 2, 3, 4),
    });
    const outboundSegment = await continuation.recordFork(session, SCOPE, "fixture-fork", {
      ...SCOPE,
      channel: "outbound",
      startMs: 0,
      endMs: 1000,
      utcStart: START,
      utcEnd: END,
      bytes: Uint8Array.of(9, 10, 11, 12),
    });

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
    await expect(continuation.recordClosure(session, SCOPE, "any")).rejects.toThrow(
      /Trusted closure checkpoint index mismatch/,
    );
    expect(
      (rows as { kind: string }[]).filter((event) => event.kind === "closure").length,
    ).toBe(0);

    // Recording the same checkpoint through the normal API path first
    // lets a close claiming the now-matching index succeed.
    await continuation.recordCheckpoint(session, SCOPE, checkpointRef);
    await continuation.recordClosure(session, SCOPE, "any");
    expect(
      (rows as { kind: string }[]).filter((event) => event.kind === "closure").length,
    ).toBe(1);
  });
});

describe("UV-REC-002: ConfirmedRecordingManifests checkpoint sealing (consent/epoch/playback boundaries)", () => {
  function windowOf(
    startMs: number,
    endMs: number,
  ): { startMs: number; endMs: number; timingSource: "provider"; timingPrecision: "exact" } {
    return { startMs, endMs, timingSource: "provider", timingPrecision: "exact" };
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
      authorize: async () => ({ source: "recording_fork", channels: ["inbound", "outbound"] }),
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
    const manifest = { schemaVersion: 1 as const, scope, startMs: 0, endMs: 1000, segments };
    const seal = () => checkpoints.seal("fixture-confirmation-ledger", manifest, binding);
    const writes = () => storage.calls.filter((call) => call.method === "PUT").length;
    const before = writes();

    await expect(seal()).rejects.toThrow(/Missing trusted confirmation receipt/);

    receipt = {
      ...trustedReceipt,
      readback: { ...trustedReceipt.readback, completionSource: "local_send" as const },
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
      checkpoints.readTrusted("fixture-confirmation-ledger", binding, checkpointRef);
    const confirmed = await read(ref);
    expect(confirmed.confirmationReceipt).toEqual(trustedReceipt);

    await expect(read({ ...ref, objectVersion: "99999" })).rejects.toThrow();

    receipt = null;
    await expect(read(ref)).rejects.toThrow(/Missing trusted confirmation receipt/);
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

  async removeChannelFromBridge(bridgeId: string, channelId: string): Promise<void> {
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
    const admission: PbxAdmissionPort = { admitCall: vi.fn(async () => gate.promise) };
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
    const admitted = vi.fn();
    controller.on("call.admitted", admitted);

    const started = controller.handleEvent(inboundStasisStart("chan-1", "0288001000", "0912345678"));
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
    ari.createBridgeGate = { bridgeId: "bridge-session-1", promise: gate.promise };
    const admission: PbxAdmissionPort = {
      admitCall: vi.fn(async () => ({
        sessionId: "session-1",
        callAuthorityToken: "token-1",
        lineCapability: FIXTURE_LINE_CAPABILITY,
      })),
    };
    const controller = new StasisCallController(ari, admission, CONTROLLER_OPTIONS);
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

    expect(ari.calls.some((c) => c.startsWith("createExternalMedia:"))).toBe(false);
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
        authorize: async () => ({ source: "recording_fork", channels: ["inbound", "outbound"] }),
      },
      closure: {
        resolve: async (credential) =>
          credential === "pbx-call-authority-verified-close"
            ? { endMs: 1000, endedAt: END, closedEventId: "close-1", checkpointRefs: [] }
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

    const writesBefore = storage.calls.filter((call) => call.method === "PUT").length;
    for (const untrustedSignal of [
      "media.closed:carrier_hangup",
      "outbound_frame_sent",
      "audio.inbound",
    ]) {
      await expect(
        continuation.recordClosure("session-fixture", SCOPE, untrustedSignal),
      ).rejects.toThrow(RecordingEvidenceError);
    }
    expect(storage.calls.filter((call) => call.method === "PUT").length).toBe(writesBefore);
    expect(
      (rows as { kind: string }[]).filter((event) => event.kind === "closure").length,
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
        accessTokenSource: { getAccessToken: async () => FIXTURE_METADATA_TOKEN },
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
    await expect(source.ingress.authorize("any-credential", SCOPE)).rejects.toThrow(
      RecordingEvidenceError,
    );
  });

  it("closure.resolve always returns null -- no fabricated trusted closure", async () => {
    const source = createPbxRecordingContinuationSource(new EventEmitter());
    await expect(source.closure.resolve("any-credential", SCOPE)).resolves.toBeNull();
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
      async createExternalMediaChannel(
        params: CreateExternalMediaChannelParams,
      ): Promise<AriChannel> {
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
      recording: { name, format: "wav", target_uri: targetUri, cause: "hangup" },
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
    expect(gateway.controller.handleExternalMediaTextFrame(
      "conn-dir-1",
      "MEDIA_START connection_id:conn-dir-1 channel:WebSocket/conn-dir-1/1 format:ulaw optimal_frame_size:160 ptime:20",
    )).toMatchObject({ kind: "media_start", sessionId });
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
      expect(ari.calls).toContain(`record:snoop-in-${sessionId}:rec-in-${sessionId}`);
      expect(ari.calls).toContain(`record:snoop-out-${sessionId}:rec-out-${sessionId}`);
    });
  }

  function makeGateway(
    ari: DirectionalRecordingAriClient,
    attachRecording: PbxRecordingAttacher = async () => ({ close() {} }),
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

  it("seals both directions and closes once both ARI recordings genuinely finish and the call ends -- fork/closed activate for real, ingress rejects any other scope or credential", async () => {
    const ari = new DirectionalRecordingAriClient();
    const sessionId = "session-chan-dir-1";
    ari.storedFiles.set(`rec-in-${sessionId}`, recordingWav(30_000, [1, 2, 3, 4]));
    ari.storedFiles.set(`rec-out-${sessionId}`, recordingWav(28_000, [5, 6, 7, 8, 9]));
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
    const handle = source.subscribe(sessionId, scope, { fork, checkpoint, closed });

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
      input: { channel: string; bytes: Uint8Array; endMs: number; utcStart: string };
    };
    expect(firstForkCall.input.channel).toBe("inbound");
    expect(firstForkCall.input.endMs).toBe(30_000);
    expect(firstForkCall.input.bytes).toHaveLength(480_044);
    expect([...firstForkCall.input.bytes.subarray(44, 48)]).toEqual([1, 2, 3, 4]);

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
      timestamp: new Date(Date.parse(firstForkCall.input.utcStart) + 28_000).toISOString(),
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
      source.closure.resolve(closureCredential, { ...scope, legId: "other-leg" }),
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
    ari.storedFiles.set(`rec-out-${sessionId}`, recordingWav(500).subarray(0, -2));
    const gateway = makeGateway(ari);
    const ready = vi.fn();
    const failed = vi.fn();
    gateway.on("call.recording_segment_ready", ready);
    gateway.on("call.recording_segment_failed", failed);

    await admitAndAttach(ari, gateway, "chan-dir-wav", sessionId);
    await gateway.controller.handleEvent(
      recordingFinishedEvent(`rec-in-${sessionId}`, `channel:snoop-in-${sessionId}`, 5),
    );
    await gateway.controller.handleEvent(
      recordingFinishedEvent(`rec-out-${sessionId}`, `channel:snoop-out-${sessionId}`, 5),
    );

    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "in", durationMs: 500 }),
    );
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({ direction: "out", reason: "invalid_recording_wav" }),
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
  ])("requires a late carrier StasisEnd and rejects a missing recording tail ($carrierEndMs ms)", async ({ carrierEndMs, closes }) => {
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
  });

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
      recordingFailedEvent(`rec-out-${sessionId}`, `channel:snoop-out-${sessionId}`),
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

  it.each([false, true])("continues the call without taps for policy eligibility %s and no recording grant", async (recordingEligible) => {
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

    expect(attached).toHaveBeenCalledWith({ channelId: "chan-dir-ineligible", sessionId, carrierLegId });
    expect(notEligible).toHaveBeenCalledTimes(recordingEligible ? 0 : 1);
    expect(attachRecording).not.toHaveBeenCalled();
    expect(ari.calls.some((c) => c.startsWith("snoop:"))).toBe(false);
    expect(ari.calls.some((c) => c.startsWith("record:"))).toBe(false);
  });

  it.each(["ready", "hangup", "wrong-leg"] as const)(
    "redeems the durable consent response on the same connected carrier leg once (%s)",
    async (outcome) => {
      const ari = new DirectionalRecordingAriClient();
      const channelId = "chan-dir-consent";
      const sessionId = `session-${channelId}`;
      const legId = `fixture-leg-${channelId}`;
      const grant = "fixture-recording-authority";
      const activation: Promise<void>[] = [];
      const resume = Promise.withResolvers<void>();
      const recordAdmission = vi.fn<RecordingContinuation["recordAdmission"]>(async () => {});
      const attach = vi.fn(() => ({ close() {} }));
      let responseSequence = 0;
      const client = new VoiceApiClient({
        baseUrl: "https://fixture-api.invalid",
        fetchImpl: async (url) => {
          if (url.toString().endsWith("/pbx/call-authority/verify")) {
            await resume.promise;
            return Response.json({ data: { claims: {
              principalId: "recorder-workload",
              sessionId,
              epoch: 1,
              scope: {
                brandId: "brand",
                callId: "call",
                recordingId: "fixture-recording",
                legId: outcome === "wrong-leg" ? "foreign-leg" : legId,
              },
            } } });
          }
          expect(url.toString()).toMatch(/\/pbx-recording-events$/);
          return Response.json({ data: {
            gap: false,
            appliedThroughSequence: responseSequence,
            session: { voiceSessionId: sessionId },
            recordingAuthorityToken: grant,
          } });
        },
        onPbxRecordingAuthority: (session, token) => {
          expect(token).toBe(grant);
          activation.push(gateway.activateAuthorizedRecording(session, token));
        },
      }, { getToken: async () => "fixture-workload-token" });
      const verifier = new PbxCallAuthorityVerifier((token, op) => client.verifyPbxCallAuthority(token, op));
      const gateway = makeGateway(ari, (session, leg, token, isCurrent) =>
        attachAuthorizedPbxRecording(verifier, { recordAdmission, attach }, session, leg, token, isCurrent),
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
      await client.recordPbxRecordingEvidence(sessionId, "fixture-capability", command);
      expect(activation).toHaveLength(0);

      responseSequence = 2;
      await client.recordPbxRecordingEvidence(sessionId, "fixture-capability", command);
      await client.recordPbxRecordingEvidence(sessionId, "fixture-capability", command);
      expect(activation).toHaveLength(2);
      expect(recordAdmission).not.toHaveBeenCalled();
      if (outcome === "hangup") {
        await gateway.controller.handleEvent({
          type: "StasisEnd",
          application: "drts-voice",
          channel: { id: channelId, name: `PJSIP/carrier-trunk-${channelId}` },
        });
      }
      resume.resolve();
      await Promise.all(activation);
      const count = outcome === "ready" ? 2 : 0;
      expect(ari.calls.filter((c) => c.startsWith("record:"))).toHaveLength(count);
      expect(recordAdmission).toHaveBeenCalledTimes(count);
      if (outcome === "ready") {
        expect(recordAdmission.mock.calls.map((args) => args[3])).toEqual(["admission", "attachment"]);
        await client.recordPbxRecordingEvidence(sessionId, "fixture-capability", command);
        await Promise.all(activation);
        expect(ari.calls.filter((c) => c.startsWith("record:"))).toHaveLength(2);
      }
    },
  );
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
      resolveRecordingEligibility({ ...VALID_POLICY, enabled: false }, SCOPE, NOW),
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
        { ...VALID_POLICY, scope: { ...VALID_POLICY.scope, brandIds: ["other-brand"] } },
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
        { ...VALID_POLICY, scope: { ...VALID_POLICY.scope, brandIds: "brand-1" } },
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
      const { main } = await import("../../../apps/voice-media-worker/src/server");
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
  const closureEvent = (checkpointRefs: Array<ReturnType<typeof manifest>>) => ({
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
          return { rows: [{ scope_id: "fixture-scope", brand_id: scope.brandId }] };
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
    const result = await replay([checkpointEvent("one"), checkpointEvent("two")], [
      manifest("one"),
    ]);
    expect(result).toMatchObject({
      accepted: false,
      reason: "voice_recording_closure_checkpoint_index_changed",
      queuedFinalize: 0,
      recordedClosure: false,
    });
  });

  it("accepts a closure whose checkpointRefs exactly match this recording's own recorded checkpoint history, in order, and enqueues exactly one finalize", async () => {
    const result = await replay([checkpointEvent("one"), checkpointEvent("two")], [
      manifest("one"),
      manifest("two"),
    ]);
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
 * wire the pinned Asterisk `STOP_MEDIA_BUFFERING`/`MEDIA_BUFFERING_
 * COMPLETED` vendor acknowledgment (chan_websocket.c, same pinned 22.6.0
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
        throw new Error("event-stream socket factory should not be used in this fixture");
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
      "MEDIA_START connection_id:conn-playback-1 channel:WebSocket/conn-playback-1/1 format:ulaw optimal_frame_size:160 ptime:20",
    );
    return { gateway, sessionId, socket, outgoing, detached, onFrame };
  }

  function pendingMarker(
    f: Awaited<ReturnType<typeof fixture>>,
    fence: ReturnType<PbxGateway["capturePlaybackFence"]>,
    signal: AbortSignal,
  ) {
    let value:
      | { accepted: true; receipt: Awaited<ReturnType<PbxGateway["awaitPlaybackBoundary"]>> }
      | { accepted: false; reason: string }
      | undefined;
    const task = f.gateway.awaitPlaybackBoundary(f.sessionId, fence, signal).then(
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
    if (!lastCommand) throw new Error("expected a STOP_MEDIA_BUFFERING command to be sent");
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
    expect(f.outgoing[0]).toBe("(audio)");
    expect(f.outgoing[1]).toBe(`STOP_MEDIA_BUFFERING ${marker.id}`);

    f.onFrame("MEDIA_BUFFERING_COMPLETED 2034c0b5-923c-4c9d-a575-fb2897880332");
    await Promise.resolve();
    expect(marker.read()).toBeUndefined();
    expect(f.detached).toEqual([]);

    f.onFrame(`MEDIA_BUFFERING_COMPLETED ${marker.id}`);
    const good = await marker.task;
    expect(good).toMatchObject({
      accepted: true,
      receipt: { sessionId: f.sessionId, connectionId: "conn-playback-1", markerId: marker.id },
    });

    await expect(f.gateway.awaitPlaybackBoundary(f.sessionId, fence, AbortSignal.timeout(1500)))
      .rejects.toThrow("pbx_playback_fence_stale");
    const nextFence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.sendAudio(f.sessionId, new Uint8Array(160).fill(2));
    const replayed = pendingMarker(f, nextFence, AbortSignal.timeout(1500));
    f.onFrame(`MEDIA_BUFFERING_COMPLETED ${marker.id}`);
    await Promise.resolve();
    expect(replayed.read()).toBeUndefined();
    f.gateway.flush(f.sessionId);
    const afterFlush = await replayed.task;
    expect(afterFlush).toMatchObject({ accepted: false, reason: "pbx_playback_boundary_invalidated" });
  });

  it("does not issue a playback marker for an empty playback", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    const result = f.gateway.awaitPlaybackBoundary(f.sessionId, fence, AbortSignal.timeout(1500));
    completeIssuedMarker(f);
    await expect(result).rejects.toThrow("pbx_playback_boundary_audio_missing");
    expect(f.outgoing).toEqual([]);
  });

  it("invalidates playback evidence for a truncated tail after a complete frame", async () => {
    const f = await fixture();
    const fence = f.gateway.capturePlaybackFence(f.sessionId);
    f.gateway.sendAudio(f.sessionId, new Uint8Array(160).fill(1));
    f.onFrame("MEDIA_XOFF");
    expect(f.gateway.sendAudio(f.sessionId, Uint8Array.of(1, 2))).toBe("queued");
    f.onFrame("MEDIA_XON");
    const result = f.gateway.awaitPlaybackBoundary(f.sessionId, fence, AbortSignal.timeout(1500));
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
      .then(() => "unexpected receipt", (error: Error) => error.message);
    expect(stale).toMatch(/pbx_playback_fence_stale/);

    const other = await fixture();
    const wrongLeg = await other.gateway
      .awaitPlaybackBoundary(
        other.sessionId,
        { connectionId: "different-connection", generation: 0 },
        AbortSignal.timeout(1500),
      )
      .then(() => "unexpected receipt", (error: Error) => error.message);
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
    expect(afterAbort).toMatchObject({ accepted: false, reason: "pbx_playback_boundary_aborted" });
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
      .then(() => "unexpected receipt", (error: Error) => error.message);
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

/**
 * UV-REC-002: `PbxRecordingConsentDriver`
 * (`../../../apps/voice-media-worker/src/pbx/recording-consent-flow.ts`) is
 * the piece `StasisCallController.activateAuthorizedRecording` has waited
 * on since `50a7d0871`'s `onPbxRecordingAuthority` wiring landed -- nothing
 * before this suite ever actually played the disclosure, captured a
 * qualifying DTMF, or submitted the `recording_notice_delivered`/
 * `recording_consent_received` evidence pair `issueRecordingAuthority`
 * (apps/api's `voice-pbx-admission.service.ts`) requires before it mints
 * that authority. Drives a REAL `PbxGateway`/`StasisCallController`/
 * `ExternalMediaSocket` through the actual admission/bridge/ExternalMedia/
 * `MEDIA_START`/`STOP_MEDIA_BUFFERING` entry points (same fixture
 * conventions as the suites above), a REAL ARI `ChannelVarset` notice-clock
 * echo and `ChannelDtmfReceived` evidence, and a REAL `VoiceApiClient`
 * against a fixture `fetchImpl` standing in only for the actual apps/api
 * HTTP boundary -- never a stub of this driver's own qualification or
 * sequencing logic.
 */
describe("UV-REC-002: PbxRecordingConsentDriver (disclosure playback -> qualified DTMF -> durable consent evidence)", () => {
  const SESSION_ID = "session-consent-1";
  const CHANNEL_ID = "chan-consent-1";
  const CARRIER_LEG_ID = "leg-consent-1";
  const CREATED_AT = "2026-12-02T12:00:00.000Z";
  const NOTICE_CLOCK_VARIABLE = "DRTS_RECORDING_NOTICE_CLOCK";
  const NOTICE: RecordingConsentNoticeAudio = {
    bytes: new Uint8Array(160).fill(7),
    consentEvidenceRef: "fixture-consent-ref",
    disclosureTextVersion: "fixture-disclosure-v1",
    expectedDigit: "1",
  };
  const DRIVER_OPTIONS = { noticeTimeoutMs: 2_000, consentTimeoutMs: 2_000, maxSequenceAttempts: 5 };

  class ConsentFlowAriClient extends FakeAriClient {
    readonly variableSets: { channelId: string; variable: string; value: string }[] = [];

    async createExternalMediaChannel(
      params: CreateExternalMediaChannelParams,
    ): Promise<AriChannel> {
      this.calls.push(`createExternalMedia:${params.data}:${params.format}`);
      return {
        id: "em-consent-1",
        name: "WebSocket/conn-consent-1/1",
        channelvars: { [MEDIA_WEBSOCKET_CONNECTION_ID_VAR]: "conn-consent-1" },
      };
    }

    async createSnoopChannel(
      params: CreateSnoopChannelParams,
    ): Promise<AriChannel> {
      this.calls.push(
        `snoop:${params.sourceChannelId}:${params.spy}:${params.snoopId}`,
      );
      return { id: params.snoopId, name: `Snoop/${params.sourceChannelId}-${params.snoopId}` };
    }

    async recordChannel(
      channelId: string,
      params: RecordChannelParams,
    ): Promise<{ name: string }> {
      this.calls.push(`record:${channelId}:${params.name}`);
      return { name: params.name };
    }

    async setChannelVariable(
      channelId: string,
      variable: string,
      value: string,
    ): Promise<void> {
      this.variableSets.push({ channelId, variable, value });
    }
  }

  function fixtureSocket() {
    const handlers = new Map<string, (event: PbxWebSocketEvent) => void>();
    const outgoing: string[] = [];
    const socket: PbxWebSocketLike = {
      send: (frame: string | Uint8Array) => {
        outgoing.push(typeof frame === "string" ? frame : "(audio)");
      },
      close: () => {
        handlers.get("close")?.({});
      },
      addEventListener: (name, handler) => {
        handlers.set(name, handler);
      },
    };
    return {
      socket,
      outgoing,
      onFrame: (text: string) => handlers.get("message")?.({ data: text }),
    };
  }

  /** A fixture apps/api that tracks one session's own durable control-event
   * watermark exactly like the real `voice.session_event` table does --
   * `/pbx-recording-events` only ever "applies" a submission whose
   * `sequence` is the current watermark + 1, otherwise responds `gap:true`
   * with the real `appliedThroughSequence`, mirroring
   * `VoiceSessionService.recordControlEvent`'s own contract
   * (apps/api's `voice-session.service.ts`). `forceGapOnce` simulates a
   * concurrent writer that already advanced the watermark past this
   * driver's own (correctly-read-at-the-time) guess; `forceConflictOnce`
   * simulates a DIFFERENT concurrent writer winning the exact same slot
   * with different content -- a thrown `VOICE_ACTION_PAYLOAD_CONFLICT`
   * (409), never a `gap` response, exactly as that service's own
   * dedup-vs-gap distinction requires. */
  function fakeApiClient(
    options: {
      onPbxRecordingAuthority?: (sessionId: string, token: string) => void;
      forceGapOnce?: boolean;
      forceConflictOnce?: boolean;
    } = {},
  ) {
    let watermark = 0;
    let gapArmed = options.forceGapOnce ?? false;
    let conflictArmed = options.forceConflictOnce ?? false;
    const submissions: Array<{
      sequence: number;
      eventType: string;
      sourceEventId: string;
      payload: unknown;
    }> = [];
    const client = new VoiceApiClient(
      {
        baseUrl: "https://fixture-api.invalid",
        ...(options.onPbxRecordingAuthority
          ? { onPbxRecordingAuthority: options.onPbxRecordingAuthority }
          : {}),
        fetchImpl: (async (url: string | URL, init?: RequestInit) => {
          const target = url.toString();
          const body = init?.body
            ? (JSON.parse(init.body as string) as Record<string, unknown>)
            : undefined;
          if (target.endsWith("/dialogue-snapshot")) {
            return Response.json({
              data: {
                session: {
                  voiceSessionId: SESSION_ID,
                  sessionVersion: 1,
                  resourceScopeId: "resource-scope-1",
                  routeProfileVersion: 1,
                  leaseEpoch: 0,
                  inputEpoch: 0,
                  pendingInput: false,
                  lastAppliedControlSequence: watermark,
                },
                snapshot: null,
              },
            });
          }
          if (target.endsWith("/pbx-recording-events")) {
            if (conflictArmed) {
              conflictArmed = false;
              return Response.json(
                { error: { code: "VOICE_ACTION_PAYLOAD_CONFLICT", message: "fixture conflict" } },
                { status: 409 },
              );
            }
            const sequence = body!.sequence as number;
            if (gapArmed) {
              // Simulates a concurrent writer that already durably applied
              // several further events for this same session between this
              // driver's own watermark read and this submission -- the
              // guessed `sequence` never lands, and the real watermark has
              // genuinely moved past it, not just "reported" as moved.
              gapArmed = false;
              watermark += 4;
              return Response.json({
                data: {
                  gap: true,
                  applied: false,
                  deduped: false,
                  appliedThroughSequence: watermark,
                  session: { voiceSessionId: SESSION_ID, sessionVersion: 1, inputEpoch: 0, pendingInput: false },
                },
              });
            }
            if (sequence !== watermark + 1) {
              return Response.json({
                data: {
                  gap: true,
                  applied: false,
                  deduped: false,
                  appliedThroughSequence: watermark,
                  session: { voiceSessionId: SESSION_ID, sessionVersion: 1, inputEpoch: 0, pendingInput: false },
                },
              });
            }
            watermark = sequence;
            submissions.push({
              sequence,
              eventType: body!.eventType as string,
              sourceEventId: body!.sourceEventId as string,
              payload: body!.payload,
            });
            return Response.json({
              data: {
                gap: false,
                applied: true,
                deduped: false,
                appliedThroughSequence: sequence,
                session: { voiceSessionId: SESSION_ID, sessionVersion: 1, inputEpoch: 0, pendingInput: false },
                ...(body!.eventType === "recording_consent_received"
                  ? { recordingAuthorityToken: "fixture-recording-authority" }
                  : {}),
              },
            });
          }
          throw new Error(`unexpected fixture fetch target: ${target}`);
        }) as typeof fetch,
      },
      { getToken: async () => "fixture-workload-token" },
    );
    return { client, submissions };
  }

  async function admitCallAndCreateExternalMediaChannel(
    recordingEligible = true,
  ) {
    const ari = new ConsentFlowAriClient();
    const admissionPort: PbxAdmissionPort = {
      admitCall: async () => ({
        sessionId: SESSION_ID,
        callAuthorityToken: "token-consent-1",
        carrierLegId: CARRIER_LEG_ID,
        lineCapability: FIXTURE_LINE_CAPABILITY,
        recordingEligible,
      }),
    };
    const { socket, outgoing, onFrame } = fixtureSocket();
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
        throw new Error("event-stream socket factory should not be used in this fixture");
      },
      async () => ({ close() {} }),
    );
    await gateway.controller.handleEvent({
      type: "StasisStart",
      application: "drts-voice",
      args: ["0288001000", "0912345678"],
      channel: { id: CHANNEL_ID, name: `PJSIP/carrier-trunk-${CHANNEL_ID}`, creationtime: CREATED_AT },
    });
    await vi.waitFor(() => {
      expect(ari.calls).toContain(`createExternalMedia:${SESSION_ID}:ulaw`);
    });
    return { gateway, ari, socket, outgoing, onFrame };
  }

  /** Fires the ExternalMedia leg's own `StasisStart` -- the step that makes
   * `attachMediaToCall` emit `call.media_attached` and (for an eligible
   * call) `call.recording_eligible`. Must only be called AFTER a
   * `PbxRecordingConsentDriver` is already constructed against this same
   * `gateway`, or it will never observe that eligibility signal -- this
   * is a one-shot event, not a durable state a late subscriber can replay. */
  async function attachExternalMediaLeg(
    f: Awaited<ReturnType<typeof admitCallAndCreateExternalMediaChannel>>,
  ) {
    await f.gateway.controller.handleEvent({
      type: "StasisStart",
      application: "drts-voice",
      args: [SESSION_ID],
      channel: { id: "em-consent-1", name: "WebSocket/conn-consent-1/1" },
    });
  }

  function fireMediaStart(
    f: Awaited<ReturnType<typeof admitCallAndCreateExternalMediaChannel>>,
  ) {
    f.onFrame(
      "MEDIA_START connection_id:conn-consent-1 channel:WebSocket/conn-consent-1/1 format:ulaw optimal_frame_size:160 ptime:20",
    );
  }

  /** Completes the notice's own playback-boundary marker AND its same-clock
   * ARI notice-clock echo -- exactly the two real primitives
   * (`capturePlaybackFence`/`awaitPlaybackBoundary`,
   * `observeRecordingNoticeTime`) `PbxGateway.awaitRecordingNoticeBoundary`
   * itself composes, never a shortcut around either. */
  async function completeNoticeBoundary(
    f: Awaited<ReturnType<typeof admitCallAndCreateExternalMediaChannel>>,
    occurredAt: string,
  ) {
    const markerCommand = await vi.waitFor(() => {
      const last = f.outgoing.at(-1);
      if (!last?.startsWith("STOP_MEDIA_BUFFERING")) throw new Error("marker not sent yet");
      return last;
    });
    const markerId = markerCommand.split(" ")[1]!;
    f.onFrame(`MEDIA_BUFFERING_COMPLETED ${markerId}`);
    const variableSet = await vi.waitFor(() => {
      const last = f.ari.variableSets.at(-1);
      if (!last || last.variable !== NOTICE_CLOCK_VARIABLE) throw new Error("notice clock not set yet");
      return last;
    });
    await f.gateway.controller.handleEvent({
      type: "ChannelVarset",
      application: "drts-voice",
      channel: { id: CHANNEL_ID, name: `PJSIP/carrier-trunk-${CHANNEL_ID}`, creationtime: CREATED_AT },
      variable: variableSet.variable,
      value: variableSet.value,
      timestamp: occurredAt,
    } satisfies AriChannelVarsetEvent);
    await flushMicrotasks();
  }

  /** Drains every currently-queued microtask, however deep the awaited
   * chain -- used after the notice-clock echo so the test's own next
   * action (injecting a DTMF event) never races ahead of the driver's
   * `awaitRecordingNoticeBoundary` continuation actually reaching its own
   * `awaitQualifiedDtmf` listener registration. A real deployment never
   * faces this race (ARI event delivery's own network round trip dwarfs a
   * few microtask ticks); this is purely a synchronous-fixture concern. */
  function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function dtmfEvent(
    digit: string,
    occurredAt: string,
    durationMs = 75,
  ): AriChannelDtmfReceivedEvent {
    return {
      type: "ChannelDtmfReceived",
      application: "drts-voice",
      channel: { id: CHANNEL_ID, name: `PJSIP/carrier-trunk-${CHANNEL_ID}`, creationtime: CREATED_AT },
      digit,
      duration_ms: durationMs,
      timestamp: occurredAt,
    };
  }

  it("plays the real disclosure, proves its PBX-clock notice boundary, submits the qualifying DTMF's consent evidence at the session's real next sequence, and redeems the resulting authority exactly once", async () => {
    const f = await admitCallAndCreateExternalMediaChannel();
    const activation: Promise<void>[] = [];
    const { client, submissions } = fakeApiClient({
      onPbxRecordingAuthority: (sessionId, token) => {
        activation.push(f.gateway.activateAuthorizedRecording(sessionId, token));
      },
    });
    new PbxRecordingConsentDriver(f.gateway, client, NOTICE, DRIVER_OPTIONS);

    await attachExternalMediaLeg(f);
    fireMediaStart(f);

    await vi.waitFor(() => {
      expect(f.outgoing).toContain("(audio)");
    });
    await completeNoticeBoundary(f, "2026-12-02T12:00:05.000Z");
    await f.gateway.controller.handleEvent(
      dtmfEvent("1", "2026-12-02T12:00:06.000Z"),
    );

    await vi.waitFor(() => {
      expect(submissions).toHaveLength(2);
    });
    expect(submissions[0]).toMatchObject({ sequence: 1, eventType: "recording_notice_delivered" });
    expect(submissions[0]!.payload).toMatchObject({
      outcome: "completed",
      completionSource: "provider_playback",
      consentEvidenceRef: NOTICE.consentEvidenceRef,
      disclosureTextVersion: NOTICE.disclosureTextVersion,
      expectedDigit: "1",
    });
    expect(submissions[1]).toMatchObject({ sequence: 2, eventType: "recording_consent_received" });
    expect(submissions[1]!.payload).toMatchObject({
      digit: "1",
      timingSource: "provider",
      replay: false,
      noticeSourceEventId: (submissions[0] as { sourceEventId: string }).sourceEventId,
    });
    expect(submissions[1]!.sourceEventId).toMatch(/^asterisk-dtmf:[a-f0-9]{64}$/);

    await Promise.all(activation);
    await vi.waitFor(() => {
      expect(f.ari.calls.filter((c) => c.startsWith("record:"))).toHaveLength(2);
    });
  });

  it("never submits consent for a DTMF digit reported before the notice boundary, but still accepts a later qualifying one", async () => {
    const f = await admitCallAndCreateExternalMediaChannel();
    const { client, submissions } = fakeApiClient();
    new PbxRecordingConsentDriver(f.gateway, client, NOTICE, DRIVER_OPTIONS);

    await attachExternalMediaLeg(f);
    fireMediaStart(f);
    await vi.waitFor(() => expect(f.outgoing).toContain("(audio)"));
    await completeNoticeBoundary(f, "2026-12-02T12:00:05.000Z");

    // Reported before the notice boundary even finished -- never qualifies.
    await f.gateway.controller.handleEvent(
      dtmfEvent("1", "2026-12-02T12:00:04.000Z"),
    );
    await Promise.resolve();
    expect(submissions).toHaveLength(0);

    await f.gateway.controller.handleEvent(
      dtmfEvent("1", "2026-12-02T12:00:06.000Z"),
    );
    await vi.waitFor(() => expect(submissions).toHaveLength(2));
  });

  it("never submits consent for the wrong digit, but still accepts the configured one afterward", async () => {
    const f = await admitCallAndCreateExternalMediaChannel();
    const { client, submissions } = fakeApiClient();
    new PbxRecordingConsentDriver(f.gateway, client, NOTICE, DRIVER_OPTIONS);

    await attachExternalMediaLeg(f);
    fireMediaStart(f);
    await vi.waitFor(() => expect(f.outgoing).toContain("(audio)"));
    await completeNoticeBoundary(f, "2026-12-02T12:00:05.000Z");

    await f.gateway.controller.handleEvent(
      dtmfEvent("9", "2026-12-02T12:00:06.000Z"),
    );
    await Promise.resolve();
    expect(submissions).toHaveLength(0);

    await f.gateway.controller.handleEvent(
      dtmfEvent("1", "2026-12-02T12:00:07.000Z"),
    );
    await vi.waitFor(() => expect(submissions).toHaveLength(2));
  });

  it("re-reads the durable watermark and retries forward on a gap response, landing the consent evidence at the corrected sequence", async () => {
    const f = await admitCallAndCreateExternalMediaChannel();
    const { client, submissions } = fakeApiClient({ forceGapOnce: true });
    new PbxRecordingConsentDriver(f.gateway, client, NOTICE, DRIVER_OPTIONS);

    await attachExternalMediaLeg(f);
    fireMediaStart(f);
    await vi.waitFor(() => expect(f.outgoing).toContain("(audio)"));
    await completeNoticeBoundary(f, "2026-12-02T12:00:05.000Z");
    await f.gateway.controller.handleEvent(
      dtmfEvent("1", "2026-12-02T12:00:06.000Z"),
    );

    await vi.waitFor(() => expect(submissions).toHaveLength(2));
    // The forced gap reported a watermark 4 slots ahead of this driver's own
    // guess -- the notice lands at the REAL next contiguous slot after that
    // jump, never at the originally-guessed sequence 1.
    expect(submissions[0]).toMatchObject({ sequence: 5, eventType: "recording_notice_delivered" });
    expect(submissions[1]).toMatchObject({ sequence: 6, eventType: "recording_consent_received" });
  });

  it("re-reads the durable watermark and retries after a concurrent writer's own payload conflict on the guessed sequence", async () => {
    const f = await admitCallAndCreateExternalMediaChannel();
    const { client, submissions } = fakeApiClient({ forceConflictOnce: true });
    new PbxRecordingConsentDriver(f.gateway, client, NOTICE, DRIVER_OPTIONS);

    await attachExternalMediaLeg(f);
    fireMediaStart(f);
    await vi.waitFor(() => expect(f.outgoing).toContain("(audio)"));
    await completeNoticeBoundary(f, "2026-12-02T12:00:05.000Z");
    await f.gateway.controller.handleEvent(
      dtmfEvent("1", "2026-12-02T12:00:06.000Z"),
    );

    await vi.waitFor(() => expect(submissions).toHaveLength(2));
    expect(submissions[0]).toMatchObject({ sequence: 1, eventType: "recording_notice_delivered" });
    expect(submissions[1]).toMatchObject({ sequence: 2, eventType: "recording_consent_received" });
  });

  it("aborts cleanly with no submission when the call ends before the notice boundary ever resolves", async () => {
    const f = await admitCallAndCreateExternalMediaChannel();
    const { client, submissions } = fakeApiClient();
    new PbxRecordingConsentDriver(f.gateway, client, NOTICE, DRIVER_OPTIONS);

    await attachExternalMediaLeg(f);
    fireMediaStart(f);
    await vi.waitFor(() => expect(f.outgoing).toContain("(audio)"));

    await f.gateway.controller.handleEvent({
      type: "StasisEnd",
      application: "drts-voice",
      channel: { id: CHANNEL_ID, name: `PJSIP/carrier-trunk-${CHANNEL_ID}`, creationtime: CREATED_AT },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(submissions).toHaveLength(0);
  });

  it("never plays a disclosure or attempts consent for a call the published policy made ineligible", async () => {
    const f = await admitCallAndCreateExternalMediaChannel(false);
    const { client, submissions } = fakeApiClient();
    new PbxRecordingConsentDriver(f.gateway, client, NOTICE, DRIVER_OPTIONS);

    await attachExternalMediaLeg(f);
    fireMediaStart(f);
    await Promise.resolve();
    await Promise.resolve();
    expect(f.outgoing).toEqual([]);
    expect(submissions).toHaveLength(0);
  });
});

describe("UV-REC-002: createRecordingConsentNoticeFromEnv (fail-closed-unless-configured)", () => {
  function withTempAudioFile<T>(bytes: Uint8Array, use: (path: string) => T): T {
    const path = join(
      tmpdir(),
      `uv-rec-002-notice-${Date.now()}-${Math.random().toString(36).slice(2)}.ulaw`,
    );
    writeFileSync(path, bytes);
    try {
      return use(path);
    } finally {
      unlinkSync(path);
    }
  }

  const BASE_ENV = {
    VOICE_PBX_RECORDING_NOTICE_AUDIO_PATH: undefined,
    VOICE_PBX_RECORDING_CONSENT_EVIDENCE_REF: "fixture-ref",
    VOICE_PBX_RECORDING_DISCLOSURE_TEXT_VERSION: "fixture-v1",
    VOICE_PBX_RECORDING_CONSENT_DIGIT: "1",
  };

  it("returns undefined when any required variable is missing", () => {
    expect(createRecordingConsentNoticeFromEnv({})).toBeUndefined();
    expect(
      createRecordingConsentNoticeFromEnv({
        ...BASE_ENV,
        VOICE_PBX_RECORDING_CONSENT_EVIDENCE_REF: undefined,
      } as unknown as NodeJS.ProcessEnv),
    ).toBeUndefined();
  });

  it("returns undefined when the configured digit is not a valid DTMF character", () => {
    withTempAudioFile(new Uint8Array([1, 2, 3]), (path) => {
      expect(
        createRecordingConsentNoticeFromEnv({
          ...BASE_ENV,
          VOICE_PBX_RECORDING_NOTICE_AUDIO_PATH: path,
          VOICE_PBX_RECORDING_CONSENT_DIGIT: "AB",
        } as unknown as NodeJS.ProcessEnv),
      ).toBeUndefined();
    });
  });

  it("returns undefined when the configured audio file does not exist", () => {
    expect(
      createRecordingConsentNoticeFromEnv({
        ...BASE_ENV,
        VOICE_PBX_RECORDING_NOTICE_AUDIO_PATH: "/nonexistent/uv-rec-002-notice.ulaw",
      } as unknown as NodeJS.ProcessEnv),
    ).toBeUndefined();
  });

  it("returns undefined when the configured audio file is empty", () => {
    withTempAudioFile(new Uint8Array(0), (path) => {
      expect(
        createRecordingConsentNoticeFromEnv({
          ...BASE_ENV,
          VOICE_PBX_RECORDING_NOTICE_AUDIO_PATH: path,
        } as unknown as NodeJS.ProcessEnv),
      ).toBeUndefined();
    });
  });

  it("reads the real audio file and defaults the expected digit to \"1\" when fully configured", () => {
    const bytes = new Uint8Array([9, 9, 9, 9]);
    withTempAudioFile(bytes, (path) => {
      const notice = createRecordingConsentNoticeFromEnv({
        ...BASE_ENV,
        VOICE_PBX_RECORDING_NOTICE_AUDIO_PATH: path,
        VOICE_PBX_RECORDING_CONSENT_DIGIT: undefined,
      } as unknown as NodeJS.ProcessEnv);
      expect(notice).toMatchObject({
        consentEvidenceRef: "fixture-ref",
        disclosureTextVersion: "fixture-v1",
        expectedDigit: "1",
      });
      expect(Array.from(notice!.bytes)).toEqual(Array.from(bytes));
    });
  });
});
