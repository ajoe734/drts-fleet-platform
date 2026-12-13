import {
  isValidGcsBucketName,
  type GcsObjectStoreClientConfig,
} from "./gcs-object-store-client";

type Env = NodeJS.ProcessEnv;

function value(env: Env, name: string) {
  return env[name]?.trim() || undefined;
}

function required(env: Env, name: string) {
  const configured = value(env, name);
  if (!configured) {
    throw new Error(
      `${name} is required when VOICE_RECORDING_OBJECT_STORE_PROVIDER=gcs.`,
    );
  }
  return configured;
}

/** Rejects a bucket value that is not a real GCS bucket name (e.g. one
 * containing a `/` or `\\`) before it can ever reach `GcsObjectStoreClient`
 * -- `GcsObjectStoreClient`'s own constructor re-validates this
 * independently, since this resolver is not the only way that client is
 * constructed (tests build its config directly), but failing here too
 * gives a clear, env-var-named error at the point an operator misconfigured
 * this specific variable. */
function requiredBucket(env: Env, name: string): string {
  const bucket = required(env, name);
  if (!isValidGcsBucketName(bucket)) {
    throw new Error(`${name} '${bucket}' is not a valid GCS bucket name.`);
  }
  return bucket;
}

function positiveIntegerValue(
  env: Env,
  name: string,
  fallback: number,
): number {
  const configured = value(env, name);
  if (!configured) return fallback;
  const parsed = Number(configured);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer when provided.`);
  }
  return parsed;
}

/**
 * Mirrors `resolveVoiceRecordingS3StorageConfig`'s (`./s3-object-store-
 * client.config.ts`) opt-in, fail-closed-when-absent/partial convention for
 * this worker's GCS-backed recording object store. Returns `null` when the
 * provider is unset or explicitly "disabled"; throws for any mode other
 * than "gcs", including "s3"/"s3-compatible" -- the same fail-fast-on-
 * mismatch convention the S3 resolver already uses, so a caller that picks
 * the wrong resolver for the configured provider gets a clear error rather
 * than a silently-null config.
 *
 * Deliberately resolves no credential of any kind: GCS access in
 * production is always a short-lived workload-identity access token,
 * injected into `GcsObjectStoreClient` as a `GcsAccessTokenSource`
 * dependency by its caller (outside this task's `write_scopes`), never
 * read from this static env-based config -- so no GCS secret can ever be
 * set, or land in a log, via these environment variables.
 *
 * Deliberately never resolves `apiBaseUrl` from the environment either:
 * `GcsObjectStoreClientConfig.apiBaseUrl` exists only so a test can
 * construct that config object directly and point a bearer-token-bearing
 * request at an in-process fake transport. If this resolver read an
 * `apiBaseUrl`-shaped variable from `env`, any process environment that
 * can set env vars for this worker (a misconfigured deploy, a compromised
 * sidecar, an operator typo) could silently redirect every production
 * workload-identity bearer token this client ever sends to an untrusted
 * endpoint instead of the real GCS XML API host. There is intentionally no
 * escape hatch here: production always resolves to
 * `GcsObjectStoreClient`'s own hardcoded default host.
 */
export function resolveVoiceRecordingGcsStorageConfig(
  env: Env = process.env,
): GcsObjectStoreClientConfig | null {
  const mode = value(env, "VOICE_RECORDING_OBJECT_STORE_PROVIDER")?.toLowerCase();
  if (!mode || mode === "disabled") {
    return null;
  }
  if (mode !== "gcs") {
    throw new Error(
      "VOICE_RECORDING_OBJECT_STORE_PROVIDER must be gcs, s3, s3-compatible, or disabled.",
    );
  }

  return {
    bucket: requiredBucket(env, "VOICE_RECORDING_GCS_BUCKET"),
    maxAttempts: positiveIntegerValue(
      env,
      "VOICE_RECORDING_GCS_MAX_ATTEMPTS",
      3,
    ),
    retryDelayMs: positiveIntegerValue(
      env,
      "VOICE_RECORDING_GCS_RETRY_DELAY_MS",
      50,
    ),
  };
}
