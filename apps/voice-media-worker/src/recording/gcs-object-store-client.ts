import { createHash } from "node:crypto";

import type {
  ObjectStoreClient,
  ObjectStoreGetResult,
  ObjectStorePutResult,
} from "./object-store-client";

const DEFAULT_API_BASE_URL = "https://storage.googleapis.com";
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 50;
const METADATA_HEADER_PREFIX = "x-goog-meta-";
/** Bounded per-attempt deadline for a GCS XML API request (UV-REC-002
 * review finding `1255-rec-002-gcs-stalled-transport-pre-review.json`):
 * before this, a transport that accepted the connection but never answered
 * left `send`'s own `await fetchImpl(...)` pending forever -- never
 * reaching the retry loop's own bounded-attempt-count failure path at all,
 * since that loop only ever re-enters on a *settled* rejection or a
 * retryable status, neither of which a stalled request ever produces on
 * its own. */
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** Deliberately conservative subset of GCS's own bucket-naming rules
 * (lowercase letters/digits/dot/dash/underscore, 3-222 chars, cannot start
 * or end with a dot/dash/underscore) -- just permissive enough for every
 * real bucket name this worker uses, but strict enough that a bucket value
 * can never itself be or contain a path separator ("/", "\\") or anything
 * else `objectUrl` would need to treat specially. Any value this rejects
 * genuinely cannot name a real GCS bucket. */
const GCS_BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

export function isValidGcsBucketName(bucket: string): boolean {
  return GCS_BUCKET_NAME_PATTERN.test(bucket);
}

/**
 * Short-lived OAuth2 access-token source for calling the GCS XML API with
 * workload identity -- the GCS analogue of `../server/
 * workload-identity-token-source.ts`'s `WorkloadIdentityTokenSource`, but
 * scoped to a bearer access token (the `devstorage` scope GCS actually
 * authenticates) rather than an audience-bound identity token, since
 * `storage.googleapis.com` does not accept arbitrary-audience ID tokens.
 *
 * No concrete metadata-server implementation is constructed in this task:
 * this client only ever consumes an injected instance, so no long-lived
 * GCS credential is ever read from static config, logged, or embedded here
 * -- wiring a real metadata-server-backed source into this worker's
 * production composition is `recording-adapter-factory.ts`'s job (outside
 * this task's `write_scopes`), and this task's own guardrails forbid any
 * live GCS traffic anyway.
 */
export interface GcsAccessTokenSource {
  getAccessToken(signal?: AbortSignal): Promise<string>;
}

export interface GcsObjectStoreClientConfig {
  bucket: string;
  /** Override for direct, in-test construction of this config object only
   * (routing a fake-transport test's bearer-token-bearing requests at an
   * in-process double) -- never resolved from environment variables or any
   * other runtime/operator-controlled input. `./gcs-object-store-
   * client.config.ts`'s `resolveVoiceRecordingGcsStorageConfig` (the only
   * production config path) deliberately never sets this field, so
   * production always targets the real GCS XML API host above. */
  apiBaseUrl?: string;
  /** Bounded retry count for transient (network/5xx) failures only -- a
   * 403/404/412 is never retried, since those are deterministic outcomes a
   * retry cannot change. */
  maxAttempts?: number;
  retryDelayMs?: number;
  /** Per-attempt deadline; see `DEFAULT_REQUEST_TIMEOUT_MS`'s own doc.
   * Override for tests only. */
  requestTimeoutMs?: number;
}

export interface GcsObjectStoreClientDependencies {
  accessTokenSource: GcsAccessTokenSource;
  /** Override for tests only; production always uses the real global
   * `fetch`. A test double here is the "fake transport" this adapter's own
   * put/get/retry/collision/corruption/access-denial behavior runs
   * against -- no live GCS network call is ever made by this client's own
   * test suite. */
  fetchImpl?: typeof fetch;
}

/**
 * Same-key, different-content collision: another writer's object already
 * durably occupies this exact key with bytes that do not match what this
 * call attempted to write. `putObjectVersion` never silently overwrites
 * (GCS's own `x-goog-if-generation-match: 0` precondition already prevents
 * that at the backend) and never silently keeps the other writer's content
 * under this caller's own identity -- it fails closed so the caller's own
 * object-key derivation (content-addressed per
 * `./object-store-recorder.ts`) can be re-examined instead of evidence
 * being lost or misattributed.
 */
export class GcsObjectStoreGenerationConflictError extends Error {
  constructor(key: string) {
    super(
      `GCS object store generation conflict for key '${key}': an object already exists at this key with content or recording metadata that does not match what was just written.`,
    );
    this.name = "GcsObjectStoreGenerationConflictError";
  }
}

/** Distinct from every other failure mode: a 403 is not transient (never
 * retried) and not evidence the object is absent (never treated as a
 * missing-key/first-write case). The thrown message never echoes the
 * bearer token this call used. */
export class GcsObjectStoreAccessDeniedError extends Error {
  constructor(key: string, method: "PUT" | "GET") {
    super(`GCS object store denied ${method} access to key '${key}'.`);
    this.name = "GcsObjectStoreAccessDeniedError";
  }
}

function encodeObjectName(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function encodeMetadataHeaders(
  metadata: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    headers[`${METADATA_HEADER_PREFIX}${key}`] = value;
  }
  return headers;
}

/** `Headers` normalizes every name to lowercase on both write and iteration
 * (verified against this worker's actual `fetch`/`Headers` global) -- the
 * same case-folding caveat `./object-store-recorder.ts` already documents
 * for S3 metadata keys applies here too. This always returns lowercase
 * keys; callers that compare this against a caller-supplied metadata
 * object (which may use any casing, e.g. `./object-store-recorder.ts`'s
 * camelCase segment fields) must normalize that other side's keys the same
 * way first -- see `normalizeMetadataKeys`. */
function decodeMetadataHeaders(headers: Headers): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    if (name.startsWith(METADATA_HEADER_PREFIX)) {
      metadata[name.slice(METADATA_HEADER_PREFIX.length)] = value;
    }
  }
  return metadata;
}

/** Lowercases keys only, same HTTP-header-name case-folding `Headers`
 * itself applies -- so a metadata object built with any casing compares
 * equal to one decoded from response headers via `decodeMetadataHeaders`.
 * Never changes values, and a genuine key collision after lowercasing
 * (two differently-cased variants of the same field) silently keeps
 * whichever iterates last, same as the metadata ever actually having had
 * only one value for that field would. */
function normalizeMetadataKeys(
  metadata: Readonly<Record<string, string>>,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

/** GCS's `x-goog-hash` response header packs multiple algorithms into one
 * comma-separated value, e.g. `crc32c=AAAAAA==,md5=deadbeef==`. Base64
 * values legitimately contain `=` padding, so this must split on the FIRST
 * `=` only, never a blind `split("=")`. */
function parseGoogHash(headerValue: string | null): {
  md5?: string;
  crc32c?: string;
} {
  const result: { md5?: string; crc32c?: string } = {};
  if (!headerValue) return result;
  for (const part of headerValue.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name === "md5") result.md5 = value;
    else if (name === "crc32c") result.crc32c = value;
  }
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function md5Base64(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

/** Exact key/value equality, not a subset/superset check in either
 * direction -- a dropped or an extra recording-metadata field on either
 * side is itself a mismatch `reconcilePutConflict` must fail closed on. */
function metadataEquals(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => a[key] === b[key]);
}

/**
 * `ObjectStoreClient` (`./object-store-client.ts`) backed by a real,
 * private GCS bucket, reached through the GCS XML API with a caller-
 * injected, short-lived workload-identity access token (see
 * `GcsAccessTokenSource`'s own doc) -- never a static/long-lived
 * credential. No predefined ACL is ever sent on any request this client
 * issues (no `x-goog-acl` header, no `predefinedAcl` query parameter):
 * object visibility is entirely the target bucket's own private/uniform-
 * bucket-level-access configuration, which this client cannot override and
 * never attempts to.
 *
 * `putObjectVersion` always sends `x-goog-if-generation-match: 0` -- GCS's
 * own "create only if this object does not already exist" precondition.
 * This is stricter than `S3ObjectStoreClient`'s own convention (S3 always
 * creates a new version on a same-key write, never failing a collision);
 * here, two writers racing on the exact same key must reconcile instead of
 * each silently becoming its own "current" version with no way to tell
 * which is canonical. A `412` from that precondition means the key already
 * has a live object; this client then reads it back, verifies its own
 * hash is internally consistent, and compares both bytes and recording
 * metadata: an identical, hash-verified match on both is treated as this
 * call's own write having already landed (an idempotent retry, not a
 * failure), while any mismatch -- different bytes, different metadata, or
 * a corrupted readback -- fails closed with
 * `GcsObjectStoreGenerationConflictError` (or a corruption error) -- a
 * genuine collision, never silently resolved either way.
 *
 * Every successful write is verified by an immediate readback, same
 * discipline as `S3ObjectStoreClient`: the exact bytes just sent are
 * confirmed retrievable at `(key, generation)` before this write is
 * reported durable, and GCS's own `x-goog-hash` (md5) response header is
 * cross-checked against a locally computed md5 of the bytes on both the
 * put and the get path, independent of the direct byte comparison -- two
 * different corruption/tamper detections, not one duplicated.
 */
export class GcsObjectStoreClient implements ObjectStoreClient {
  private readonly accessTokenSource: GcsAccessTokenSource;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  /** The exact origin every request this client issues must land on --
   * computed once from `apiBaseUrl` (never from caller/bucket input) and
   * checked again by `objectUrl` on every call. */
  private readonly trustedOrigin: string;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly requestTimeoutMs: number;

  constructor(
    private readonly config: GcsObjectStoreClientConfig,
    dependencies: GcsObjectStoreClientDependencies,
  ) {
    // Fails closed before any bearer token is ever fetched or attached: a
    // bucket value that is itself a path/authority fragment (e.g. a
    // leading "/" or "\\") must never reach `objectUrl`.
    if (!isValidGcsBucketName(config.bucket)) {
      throw new Error(
        `GCS object store bucket '${config.bucket}' is not a valid GCS bucket name.`,
      );
    }
    this.accessTokenSource = dependencies.accessTokenSource;
    this.fetchImpl = dependencies.fetchImpl ?? fetch;
    this.apiBaseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
    this.trustedOrigin = new URL(this.apiBaseUrl).origin;
    this.maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async putObjectVersion(
    key: string,
    bytes: Uint8Array,
    metadata: Readonly<Record<string, string>>,
  ): Promise<ObjectStorePutResult> {
    const token = await this.accessTokenSource.getAccessToken();
    const response = await this.send("PUT", this.objectUrl(key), bytes, {
      authorization: `Bearer ${token}`,
      "content-type": "application/octet-stream",
      "x-goog-if-generation-match": "0",
      ...encodeMetadataHeaders(metadata),
    });

    if (response.status === 403) {
      throw new GcsObjectStoreAccessDeniedError(key, "PUT");
    }
    if (response.status === 412) {
      return this.reconcilePutConflict(key, bytes, metadata);
    }
    if (!response.ok) {
      throw new Error(
        `GCS object store put for key '${key}' failed with HTTP ${response.status}.`,
      );
    }

    const generation = response.headers.get("x-goog-generation");
    if (!generation) {
      throw new Error(
        `GCS object store put for key '${key}' did not return a generation id -- the target bucket must have Cloud Storage Object Versioning enabled.`,
      );
    }
    const putHash = parseGoogHash(response.headers.get("x-goog-hash"));
    if (putHash.md5 && putHash.md5 !== md5Base64(bytes)) {
      throw new Error(
        `GCS object store put for key '${key}' generation '${generation}' returned an md5 hash that does not match the bytes just sent (upload corruption).`,
      );
    }

    // Immediate readback verification (see class doc): confirms the exact
    // generation is retrievable and byte-identical before this write is
    // reported durable to the caller.
    const readback = await this.getObjectVersion(key, generation);
    if (Buffer.compare(Buffer.from(readback.body), Buffer.from(bytes)) !== 0) {
      throw new Error(
        `GCS object store readback for '${key}' generation '${generation}' did not match the bytes just written.`,
      );
    }

    return { versionId: generation, storedAt: readback.storedAt };
  }

  async getObjectVersion(
    key: string,
    versionId: string,
  ): Promise<ObjectStoreGetResult> {
    const token = await this.accessTokenSource.getAccessToken();
    const response = await this.send(
      "GET",
      this.objectUrl(key, { generation: versionId }),
      null,
      { authorization: `Bearer ${token}` },
    );

    if (response.status === 403) {
      throw new GcsObjectStoreAccessDeniedError(key, "GET");
    }
    if (response.status === 404) {
      throw new Error(
        `GCS object store has no object at key '${key}' generation '${versionId}'.`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `GCS object store get for key '${key}' generation '${versionId}' failed with HTTP ${response.status}.`,
      );
    }

    const generation = response.headers.get("x-goog-generation");
    // GCS honors an exact `generation` query parameter or fails the call
    // outright -- this re-check guards against a double or test-double
    // transport that silently substitutes the bucket's current (possibly
    // newer) generation instead of the one actually requested.
    if (generation !== versionId) {
      throw new Error(
        `GCS object store returned generation '${generation ?? "unknown"}' for key '${key}', expected '${versionId}'.`,
      );
    }

    const body = new Uint8Array(await response.arrayBuffer());
    const hash = parseGoogHash(response.headers.get("x-goog-hash"));
    if (hash.md5 && hash.md5 !== md5Base64(body)) {
      throw new Error(
        `GCS object store get for key '${key}' generation '${versionId}' returned bytes whose md5 does not match the store's own x-goog-hash header (corruption detected).`,
      );
    }

    const lastModified = response.headers.get("last-modified");
    if (!lastModified) {
      throw new Error(
        `GCS object store response for '${key}' generation '${versionId}' has no Last-Modified header.`,
      );
    }

    return {
      body,
      versionId: generation,
      storedAt: new Date(lastModified).toISOString(),
      metadata: decodeMetadataHeaders(response.headers),
    };
  }

  /** Reached only on a `412` from `putObjectVersion`'s own create-only
   * precondition: reads the key's current live object back (no
   * `generation` query parameter -- the live/current object, whichever
   * generation that is) and reconciles against what this call attempted to
   * write. See class doc for the idempotent-retry vs. genuine-collision
   * split.
   *
   * Never attests durability on bytes alone: the readback's own
   * `x-goog-hash` is cross-checked against the bytes actually received
   * first (same corruption discipline `getObjectVersion` already applies),
   * and the live object's recording metadata must exactly match what this
   * call attempted to write, not just its bytes -- identical audio bytes
   * recorded under a different `recordingId`/`checksum`/timing metadata
   * are not this call's own write having landed, and reporting that as a
   * successful idempotent retry would silently misattribute evidence. */
  private async reconcilePutConflict(
    key: string,
    bytes: Uint8Array,
    metadata: Readonly<Record<string, string>>,
  ): Promise<ObjectStorePutResult> {
    const token = await this.accessTokenSource.getAccessToken();
    const response = await this.send(
      "GET",
      this.objectUrl(key),
      null,
      { authorization: `Bearer ${token}` },
    );

    if (response.status === 403) {
      throw new GcsObjectStoreAccessDeniedError(key, "GET");
    }
    if (!response.ok) {
      throw new Error(
        `GCS object store could not read the existing object at key '${key}' after a generation-match conflict (HTTP ${response.status}).`,
      );
    }

    const existingGeneration = response.headers.get("x-goog-generation");
    if (!existingGeneration) {
      throw new Error(
        `GCS object store conflict readback for key '${key}' returned no generation id.`,
      );
    }
    const existingBody = new Uint8Array(await response.arrayBuffer());
    const existingHash = parseGoogHash(response.headers.get("x-goog-hash"));
    if (existingHash.md5 && existingHash.md5 !== md5Base64(existingBody)) {
      throw new Error(
        `GCS object store conflict readback for key '${key}' generation '${existingGeneration}' returned bytes whose md5 does not match the store's own x-goog-hash header (corruption detected) -- never attested as a durable idempotent retry.`,
      );
    }
    if (Buffer.compare(Buffer.from(existingBody), Buffer.from(bytes)) !== 0) {
      throw new GcsObjectStoreGenerationConflictError(key);
    }
    const existingMetadata = decodeMetadataHeaders(response.headers);
    if (!metadataEquals(existingMetadata, normalizeMetadataKeys(metadata))) {
      throw new GcsObjectStoreGenerationConflictError(key);
    }

    // Idempotent retry / resolved generation race: the key already durably
    // holds these exact bytes and recording metadata (this call's own
    // write landed first, or a concurrent duplicate of it did) -- the same
    // successful outcome this method would have returned had its own PUT
    // not lost the race.
    const lastModified = response.headers.get("last-modified");
    if (!lastModified) {
      throw new Error(
        `GCS object store conflict readback for key '${key}' generation '${existingGeneration}' has no Last-Modified header.`,
      );
    }
    return {
      versionId: existingGeneration,
      storedAt: new Date(lastModified).toISOString(),
    };
  }

  /** Builds every request URL off a freshly-parsed copy of `apiBaseUrl`
   * and assigns `bucket`/`key` only via the `pathname` setter -- never by
   * interpolating them into a string handed to the two-argument `new
   * URL(relative, base)` form, which (already validated bucket aside, as
   * defense in depth) treats a leading `//` or `\\` in that string as a
   * new authority and would silently redirect this client's bearer token
   * off `apiBaseUrl`'s own host. The `pathname` setter can only ever set
   * the path on the URL it is called on; it cannot change that URL's
   * origin. The explicit origin check below is a second, independent
   * guard against ever sending a request anywhere else. */
  private objectUrl(
    key: string,
    query: Readonly<Record<string, string>> = {},
  ): URL {
    const url = new URL(this.apiBaseUrl);
    url.pathname = `/${encodeURIComponent(this.config.bucket)}/${encodeObjectName(key)}`;
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }
    if (url.origin !== this.trustedOrigin) {
      throw new Error(
        `GCS object store refused to send a request to untrusted origin '${url.origin}' (expected '${this.trustedOrigin}').`,
      );
    }
    return url;
  }

  private isRetryableStatus(status: number): boolean {
    return status >= 500 && status < 600;
  }

  /** Bounded retry for transient failures only (network errors and 5xx
   * responses) -- a `403`/`404`/`412` is returned as-is on the first
   * attempt, since those are deterministic backend decisions a retry
   * cannot change. The final attempt's response/error is always surfaced
   * (never silently swallowed), so an exhausted retry still fails with a
   * concrete HTTP status or transport error for the caller to evidence. */
  private async send(
    method: "PUT" | "GET",
    url: URL,
    body: Uint8Array | null,
    headers: Readonly<Record<string, string>>,
  ): Promise<Response> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      let response: Response;
      try {
        // Re-copied via `new Uint8Array(body)` rather than sent as-is: the
        // incoming `Uint8Array` is typed generically over `ArrayBufferLike`
        // (which also admits `SharedArrayBuffer`), while `fetch`'s
        // `BodyInit` requires one backed specifically by `ArrayBuffer`
        // (`tsc --noEmit` TS2322 otherwise). The copy's own buffer is
        // always a fresh, non-shared `ArrayBuffer` by spec, so this is a
        // type-level narrowing only -- the bytes themselves are unchanged.
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: body === null ? null : new Uint8Array(body),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch (err) {
        if (attempt < this.maxAttempts) {
          await sleep(this.retryDelayMs);
          continue;
        }
        throw new Error(
          `GCS object store unable to reach storage for ${method} '${url.pathname}' after ${attempt} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (this.isRetryableStatus(response.status) && attempt < this.maxAttempts) {
        await sleep(this.retryDelayMs);
        continue;
      }
      return response;
    }
    // Unreachable: the loop above always either returns or throws by its
    // final iteration (attempt === this.maxAttempts never re-enters the
    // retry branch). Kept only so the function's return type is total.
    throw new Error(
      `GCS object store exhausted ${this.maxAttempts} attempt(s) for ${method} '${url.pathname}'.`,
    );
  }
}
