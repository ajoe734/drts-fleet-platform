import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  GcsObjectStoreAccessDeniedError,
  GcsObjectStoreClient,
  GcsObjectStoreGenerationConflictError,
  type GcsAccessTokenSource,
} from "../../../apps/voice-media-worker/src/recording/gcs-object-store-client";
import { resolveVoiceRecordingGcsStorageConfig } from "../../../apps/voice-media-worker/src/recording/gcs-object-store-client.config";
import { ObjectStoreRecorderObjectStore } from "../../../apps/voice-media-worker/src/recording/object-store-recorder";

/**
 * UV-REC-001: every test in this suite runs against `FakeGcsStorage`
 * below, an in-memory stand-in for the GCS XML API injected as
 * `GcsObjectStoreClient`'s own `fetchImpl` dependency. No test performs a
 * live GCS network call, and no GCS credential of any kind is used --
 * `StaticAccessTokenSource` hands back a deliberately obviously-fake
 * string, and every assertion that inspects thrown error messages or
 * recorded requests confirms that token string is never echoed anywhere
 * this client produces.
 */

const FAKE_TOKEN = "fake-workload-identity-access-token-do-not-use";

class StaticAccessTokenSource implements GcsAccessTokenSource {
  async getAccessToken(): Promise<string> {
    return FAKE_TOKEN;
  }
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
 * Minimal in-memory model of the GCS XML API surface
 * `GcsObjectStoreClient` actually calls: PUT with
 * `x-goog-if-generation-match` precondition, GET by `generation` query
 * parameter (or the live/current object when omitted), `x-goog-generation`
 * / `x-goog-hash` / `Last-Modified` response headers, and `x-goog-meta-*`
 * custom metadata headers. Deliberately does not implement anything this
 * client never calls (listing, deletion, multipart/resumable uploads).
 */
class FakeGcsStorage {
  readonly calls: RecordedCall[] = [];
  private readonly generations = new Map<string, StoredGeneration>();
  private readonly live = new Map<string, string>();
  private nextGeneration = 1;
  private forcedStatuses: number[] = [];
  private accessDeniedKey: string | undefined;
  private corruptNextGetHash = false;
  private corruptNextGetBody = false;
  private forgedGenerationForNextRead: string | undefined;

  /** Queues `n` consecutive transient failures (HTTP 503) for the very
   * next fetch calls, regardless of method -- simulates a flaky transport
   * that this client's bounded retry must recover from. */
  forceTransientFailures(count: number): void {
    for (let i = 0; i < count; i++) this.forcedStatuses.push(503);
  }

  denyAccessTo(key: string): void {
    this.accessDeniedKey = key;
  }

  /** Next GET response will carry a `x-goog-hash` value that does not
   * match the bytes actually returned -- simulates GCS's own hash header
   * disagreeing with the body it served (storage-side corruption). */
  corruptNextReadHash(): void {
    this.corruptNextGetHash = true;
  }

  /** Next GET response will carry different bytes than the ones stored at
   * put time, but an internally-consistent hash header for those (wrong)
   * bytes -- simulates a readback that silently returns the wrong
   * generation's content undetected by hash alone. */
  corruptNextReadBody(): void {
    this.corruptNextGetBody = true;
  }

  /** Next GET response will report a different `x-goog-generation` than
   * the one actually requested/stored -- simulates a transport (or a
   * misbehaving double) that silently substitutes a different object
   * identity than the one asked for. */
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
    if (this.accessDeniedKey === objectKey) {
      return new Response(null, { status: 403 });
    }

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

    if (this.forgedGenerationForNextRead) {
      const forged = this.forgedGenerationForNextRead;
      this.forgedGenerationForNextRead = undefined;
      return new Response(entry.body, {
        status: 200,
        headers: {
          "x-goog-generation": forged,
          "x-goog-hash": `crc32c=AAAAAA==,md5=${md5Base64(entry.body)}`,
          "last-modified": entry.updatedAt.toUTCString(),
          ...metadataHeaders,
        },
      });
    }

    if (this.corruptNextGetHash) {
      this.corruptNextGetHash = false;
      return new Response(entry.body, {
        status: 200,
        headers: {
          "x-goog-generation": requestedGeneration,
          "x-goog-hash": `crc32c=AAAAAA==,md5=${md5Base64(new TextEncoder().encode("not-the-real-bytes"))}`,
          "last-modified": entry.updatedAt.toUTCString(),
          ...metadataHeaders,
        },
      });
    }
    if (this.corruptNextGetBody) {
      this.corruptNextGetBody = false;
      const wrongBody = new TextEncoder().encode("silently-substituted-bytes");
      return new Response(wrongBody, {
        status: 200,
        headers: {
          "x-goog-generation": requestedGeneration,
          "x-goog-hash": `crc32c=AAAAAA==,md5=${md5Base64(wrongBody)}`,
          "last-modified": entry.updatedAt.toUTCString(),
          ...metadataHeaders,
        },
      });
    }

    return new Response(entry.body, {
      status: 200,
      headers: {
        "x-goog-generation": requestedGeneration,
        "x-goog-hash": `crc32c=AAAAAA==,md5=${md5Base64(entry.body)}`,
        "last-modified": entry.updatedAt.toUTCString(),
        ...metadataHeaders,
      },
    });
  }
}

function md5Base64(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

function makeClient(storage: FakeGcsStorage) {
  return new GcsObjectStoreClient(
    { bucket: "voice-recording-test", retryDelayMs: 0 },
    {
      accessTokenSource: new StaticAccessTokenSource(),
      fetchImpl: storage.fetch,
    },
  );
}

describe("GcsObjectStoreClient", () => {
  it("conditionally creates a new object (x-goog-if-generation-match: 0), verifies it by immediate readback, and returns the backend-assigned generation/timestamp", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const bytes = new TextEncoder().encode("segment bytes");

    const result = await client.putObjectVersion("voice-recording/key", bytes, {
      channel: "inbound",
    });

    expect(result.versionId).toBe("1");
    expect(new Date(result.storedAt).toString()).not.toBe("Invalid Date");

    const putCall = storage.calls.find((call) => call.method === "PUT");
    expect(putCall?.headers.get("x-goog-if-generation-match")).toBe("0");
    // Never a predefined/public ACL on any request this client issues.
    for (const call of storage.calls) {
      expect(call.headers.has("x-goog-acl")).toBe(false);
      expect(call.url.searchParams.has("predefinedAcl")).toBe(false);
    }
  });

  it("round-trips real recorder segments through ObjectStoreRecorderObjectStore on top of the GCS client", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const recorder = new ObjectStoreRecorderObjectStore(client);

    const bytes = new TextEncoder().encode("recorded-audio-bytes");
    const scope = {
      brandId: "brand-1",
      callId: "call-1",
      recordingId: "rec-1",
      legId: "leg-1",
    };
    const written = await recorder.putRecordingImmutable(
      {
        ...scope,
        channel: "inbound" as const,
        startMs: 0,
        endMs: 1000,
        utcStart: "2026-07-24T09:00:00.000Z",
        utcEnd: "2026-07-24T09:00:01.000Z",
        checksum: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.length,
        source: "recording_fork" as const,
      },
      bytes,
    );

    const read = await recorder.readVersion(scope, written.objectKey, written.objectVersion);

    expect(Buffer.from(read.bytes)).toEqual(Buffer.from(bytes));
    expect(read.recordingMetadata).toEqual({
      ...scope,
      channel: "inbound",
      startMs: 0,
      endMs: 1000,
      utcStart: "2026-07-24T09:00:00.000Z",
      utcEnd: "2026-07-24T09:00:01.000Z",
      checksum: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.length,
      source: "recording_fork",
      objectKey: written.objectKey,
      objectVersion: written.objectVersion,
      durableAt: written.durableAt,
    });
  });

  it("retries a transient 503 and succeeds once the backend recovers", async () => {
    const storage = new FakeGcsStorage();
    storage.forceTransientFailures(1);
    const client = makeClient(storage);

    const result = await client.putObjectVersion(
      "voice-recording/key",
      new TextEncoder().encode("bytes"),
      {},
    );

    expect(result.versionId).toBe("1");
    const putCalls = storage.calls.filter((call) => call.method === "PUT");
    expect(putCalls.length).toBe(2);
  });

  it("fails closed after exhausting bounded retries against a persistently failing backend", async () => {
    const storage = new FakeGcsStorage();
    storage.forceTransientFailures(5);
    const client = makeClient(storage);

    await expect(
      client.putObjectVersion("voice-recording/key", new TextEncoder().encode("bytes"), {}),
    ).rejects.toThrow(/HTTP 503/);
  });

  it("treats a same-key, same-content generation race as an idempotent success (second writer reconciles instead of colliding)", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const bytes = new TextEncoder().encode("identical payload");

    const first = await client.putObjectVersion("voice-recording/key", bytes, {});
    const second = await client.putObjectVersion("voice-recording/key", bytes, {});

    expect(second.versionId).toBe(first.versionId);
    expect(second.storedAt).toBe(first.storedAt);
  });

  it("fails closed on a same-key, same-content generation race when the live object's recording metadata does not match this call's own write (never attests durability for someone else's recording identity)", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const bytes = new TextEncoder().encode("identical payload");

    await client.putObjectVersion("voice-recording/key", bytes, {
      recordingId: "rec-1",
    });

    await expect(
      client.putObjectVersion("voice-recording/key", bytes, {
        recordingId: "rec-2",
      }),
    ).rejects.toThrow(GcsObjectStoreGenerationConflictError);
  });

  it("fails closed on a same-key, same-content generation race when the conflict readback's own x-goog-hash does not match the bytes it served (never attests durability on a corrupted reconciliation read)", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const bytes = new TextEncoder().encode("identical payload");

    await client.putObjectVersion("voice-recording/key", bytes, {});
    storage.corruptNextReadHash();

    await expect(
      client.putObjectVersion("voice-recording/key", bytes, {}),
    ).rejects.toThrow(/corruption detected/);
  });

  it("fails closed on a same-key, different-content collision (true generation conflict)", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);

    await client.putObjectVersion(
      "voice-recording/key",
      new TextEncoder().encode("writer A's bytes"),
      {},
    );

    await expect(
      client.putObjectVersion(
        "voice-recording/key",
        new TextEncoder().encode("writer B's different bytes"),
        {},
      ),
    ).rejects.toThrow(GcsObjectStoreGenerationConflictError);
  });

  it("fails closed when a read's bytes do not match the store's own x-goog-hash header (corruption detected on read)", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const written = await client.putObjectVersion(
      "voice-recording/key",
      new TextEncoder().encode("original bytes"),
      {},
    );
    storage.corruptNextReadHash();

    await expect(
      client.getObjectVersion("voice-recording/key", written.versionId),
    ).rejects.toThrow(/corruption detected/);
  });

  it("fails closed when a put's immediate readback returns different bytes than were just written (hash-consistent but wrong generation substituted)", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    storage.corruptNextReadBody();

    await expect(
      client.putObjectVersion("voice-recording/key", new TextEncoder().encode("original bytes"), {}),
    ).rejects.toThrow(/did not match the bytes just written/);
  });

  it("fails closed on access-denied (403) without retrying and without ever echoing the bearer token in the thrown error", async () => {
    const storage = new FakeGcsStorage();
    storage.denyAccessTo("voice-recording/restricted-key");
    const client = makeClient(storage);

    await expect(
      client.putObjectVersion("voice-recording/restricted-key", new TextEncoder().encode("x"), {}),
    ).rejects.toThrow(GcsObjectStoreAccessDeniedError);

    const putCalls = storage.calls.filter(
      (call) => call.method === "PUT" && call.url.pathname.includes("restricted-key"),
    );
    expect(putCalls.length).toBe(1);

    try {
      await client.putObjectVersion(
        "voice-recording/restricted-key",
        new TextEncoder().encode("x"),
        {},
      );
      expect.unreachable("expected access-denied error");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(FAKE_TOKEN);
    }
  });

  it("fails closed on access-denied (403) for a read", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const written = await client.putObjectVersion(
      "voice-recording/key",
      new TextEncoder().encode("x"),
      {},
    );
    storage.denyAccessTo("voice-recording/key");

    await expect(
      client.getObjectVersion("voice-recording/key", written.versionId),
    ).rejects.toThrow(GcsObjectStoreAccessDeniedError);
  });

  it("fails closed when requesting a generation that was never written", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    await client.putObjectVersion("voice-recording/key", new TextEncoder().encode("x"), {});

    await expect(client.getObjectVersion("voice-recording/key", "999")).rejects.toThrow(
      /no object at key/,
    );
  });

  it("fails closed when the backend returns a different generation than requested (identity substitution)", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const written = await client.putObjectVersion(
      "voice-recording/key",
      new TextEncoder().encode("x"),
      {},
    );
    storage.forgeNextReadGeneration("other-generation");

    await expect(
      client.getObjectVersion("voice-recording/key", written.versionId),
    ).rejects.toThrow(/expected '1'/);
  });

  it("treats a duplicate real recorder segment (identical bytes and recorder-cased metadata) as an idempotent success, not a false generation conflict from header-casing", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const recorder = new ObjectStoreRecorderObjectStore(client);
    const bytes = new TextEncoder().encode("recorded-audio-bytes");
    const segment = {
      brandId: "brand-1",
      callId: "call-1",
      recordingId: "rec-1",
      legId: "leg-1",
      channel: "inbound" as const,
      startMs: 0,
      endMs: 1000,
      utcStart: "2026-07-24T09:00:00.000Z",
      utcEnd: "2026-07-24T09:00:01.000Z",
      checksum: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.length,
      source: "recording_fork" as const,
    };

    const first = await recorder.putRecordingImmutable(segment, bytes);
    // Second call repeats the exact same segment -- same content-addressed
    // key, same bytes, same recorder-cased metadata -- simulating a caller
    // retry after the first call's own response was lost in transit.
    const second = await recorder.putRecordingImmutable(segment, bytes);

    expect(second.objectVersion).toBe(first.objectVersion);
    expect(second.durableAt).toBe(first.durableAt);
  });

  it("treats an ambiguous-success retry (second writer's PUT 412s, but the live object is this call's own write) as idempotent even when the live object's metadata came from recorder-cased headers", async () => {
    const storage = new FakeGcsStorage();
    const client = makeClient(storage);
    const bytes = new TextEncoder().encode("identical payload");
    // Mixed casing on the metadata keys deliberately: the same shape the
    // real recorder (`encodeSegmentMetadataHeaders`) produces, which GCS's
    // own `Headers` lowercases in transit before this adapter ever sees it
    // again on the conflict-reconciliation readback.
    const metadata = { recordingId: "rec-1", brandId: "brand-1" };

    const first = await client.putObjectVersion("voice-recording/key", bytes, metadata);
    const second = await client.putObjectVersion("voice-recording/key", bytes, metadata);

    expect(second.versionId).toBe(first.versionId);
    expect(second.storedAt).toBe(first.storedAt);
  });
});

describe("GcsObjectStoreClient bucket validation (trusted-host confinement)", () => {
  it("rejects a bucket value before constructing the client, when it would turn the object URL into a protocol-relative authority (leading '/')", () => {
    const storage = new FakeGcsStorage();

    expect(
      () =>
        new GcsObjectStoreClient(
          { bucket: "/attacker.example.invalid", retryDelayMs: 0 },
          {
            accessTokenSource: new StaticAccessTokenSource(),
            fetchImpl: storage.fetch,
          },
        ),
    ).toThrow(/not a valid GCS bucket name/);
    expect(storage.calls.length).toBe(0);
  });

  it("rejects a backslash-prefixed bucket value (WHATWG URL parsing treats a leading backslash as a path separator too)", () => {
    const storage = new FakeGcsStorage();

    expect(
      () =>
        new GcsObjectStoreClient(
          { bucket: "\\attacker.example.invalid", retryDelayMs: 0 },
          {
            accessTokenSource: new StaticAccessTokenSource(),
            fetchImpl: storage.fetch,
          },
        ),
    ).toThrow(/not a valid GCS bucket name/);
    expect(storage.calls.length).toBe(0);
  });

  it("sends every request for a valid bucket to the configured trusted origin, with the bucket name confined to the path", async () => {
    const storage = new FakeGcsStorage();
    const client = new GcsObjectStoreClient(
      { bucket: "voice-recordings", retryDelayMs: 0 },
      {
        accessTokenSource: new StaticAccessTokenSource(),
        fetchImpl: storage.fetch,
      },
    );

    await client.putObjectVersion(
      "voice-recording/key",
      new TextEncoder().encode("bytes"),
      {},
    );

    expect(storage.calls.length).toBeGreaterThan(0);
    for (const call of storage.calls) {
      expect(call.url.origin).toBe("https://storage.googleapis.com");
      expect(call.url.pathname.startsWith("/voice-recordings/")).toBe(true);
    }
  });
});

describe("resolveVoiceRecordingGcsStorageConfig", () => {
  it("returns null when the provider is unset (opt-in, fail-closed-safe default)", () => {
    expect(resolveVoiceRecordingGcsStorageConfig({})).toBeNull();
  });

  it("returns null when explicitly disabled", () => {
    expect(
      resolveVoiceRecordingGcsStorageConfig({
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "disabled",
      }),
    ).toBeNull();
  });

  it("rejects an unrelated provider value", () => {
    expect(() =>
      resolveVoiceRecordingGcsStorageConfig({
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "s3",
      }),
    ).toThrow(/must be gcs, s3, s3-compatible, or disabled/);
  });

  it("requires a bucket when gcs is selected", () => {
    expect(() =>
      resolveVoiceRecordingGcsStorageConfig({
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
      }),
    ).toThrow(/VOICE_RECORDING_GCS_BUCKET/);
  });

  it("rejects a bucket value that is not a valid GCS bucket name (e.g. one that could redirect requests off the trusted host)", () => {
    expect(() =>
      resolveVoiceRecordingGcsStorageConfig({
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
        VOICE_RECORDING_GCS_BUCKET: "/attacker.example.invalid",
      }),
    ).toThrow(/not a valid GCS bucket name/);
  });

  it("resolves a complete config with defaults when only the bucket is given", () => {
    expect(
      resolveVoiceRecordingGcsStorageConfig({
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
        VOICE_RECORDING_GCS_BUCKET: "voice-recordings",
      }),
    ).toEqual({
      bucket: "voice-recordings",
      maxAttempts: 3,
      retryDelayMs: 50,
    });
  });

  it("resolves overrides for max attempts and retry delay", () => {
    expect(
      resolveVoiceRecordingGcsStorageConfig({
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
        VOICE_RECORDING_GCS_BUCKET: "voice-recordings",
        VOICE_RECORDING_GCS_MAX_ATTEMPTS: "5",
        VOICE_RECORDING_GCS_RETRY_DELAY_MS: "200",
      }),
    ).toEqual({
      bucket: "voice-recordings",
      maxAttempts: 5,
      retryDelayMs: 200,
    });
  });

  it("never resolves apiBaseUrl from the environment -- production bearer-token requests stay confined to the real GCS host even if an operator or a compromised process sets this variable", () => {
    const resolved = resolveVoiceRecordingGcsStorageConfig({
      VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
      VOICE_RECORDING_GCS_BUCKET: "voice-recordings",
      VOICE_RECORDING_GCS_API_BASE_URL: "https://attacker.example.invalid",
    });
    expect(resolved).not.toHaveProperty("apiBaseUrl");
    expect(resolved).toEqual({
      bucket: "voice-recordings",
      maxAttempts: 3,
      retryDelayMs: 50,
    });
  });

  it("rejects a non-positive-integer max attempts value", () => {
    expect(() =>
      resolveVoiceRecordingGcsStorageConfig({
        VOICE_RECORDING_OBJECT_STORE_PROVIDER: "gcs",
        VOICE_RECORDING_GCS_BUCKET: "voice-recordings",
        VOICE_RECORDING_GCS_MAX_ATTEMPTS: "0",
      }),
    ).toThrow(/must be a positive integer/);
  });
});
