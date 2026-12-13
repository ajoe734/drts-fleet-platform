export interface ObjectStorePutResult {
  /** Backend-assigned immutable version identifier for this write (e.g. an
   * S3 object version id). Never chosen by the caller. */
  versionId: string;
  /** Backend-observed durability timestamp for this exact version (e.g. an
   * S3 `LastModified`), read from the store's own response -- never the
   * caller's wall clock. */
  storedAt: string;
}

export interface ObjectStoreGetResult {
  body: Uint8Array;
  /** Confirmed by the backend for the version actually returned; callers
   * must verify this equals the version they requested. */
  versionId: string;
  storedAt: string;
  metadata: Readonly<Record<string, string>>;
}

/**
 * Provider-neutral boundary for a real, versioned, durable object-store
 * backend (SD section 10.1; `RecorderObjectStore`'s own doc: "Implementations
 * must use immutable versions and enforce retention/access policy").
 * Mirrors the same provider-neutral pattern `../media-provider.ts` already
 * uses for ASR/TTS: no vendor SDK type leaks into this interface, so
 * `ObjectStoreRecorderObjectStore` (`./object-store-recorder.ts`) can be
 * fully implemented and unit-tested today against this seam.
 *
 * `./s3-object-store-client.ts` implements this against a real, versioned
 * S3 bucket and is already constructed in this worker's production
 * composition (`./recording-adapter-factory.ts`). `./gcs-object-store-
 * client.ts` (UV-REC-001) implements it a second time against a real,
 * private GCS bucket reached through workload-identity-authenticated XML
 * API calls -- GCS's own generation precondition, hash readback, and
 * same-key-conflict reconciliation are specific to that implementation,
 * not part of this neutral interface. It is not yet constructed in
 * `./recording-adapter-factory.ts`; wiring a provider-selectable GCS
 * composition path (and a real workload-identity-token-minting
 * `GcsAccessTokenSource`) there is separate follow-on work, outside
 * UV-REC-001's own `write_scopes`.
 */
export interface ObjectStoreClient {
  putObjectVersion(
    key: string,
    bytes: Uint8Array,
    metadata: Readonly<Record<string, string>>,
  ): Promise<ObjectStorePutResult>;
  getObjectVersion(
    key: string,
    versionId: string,
  ): Promise<ObjectStoreGetResult>;
}
