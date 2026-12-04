import type { GcsAccessTokenSource } from "../recording/gcs-object-store-client";

/**
 * Mints this worker's own Google-signed workload identity token from the
 * real GCE/Cloud Run metadata server (Codex reopen round 5/6, R4) -- the
 * same mechanism `apps/api`'s `GoogleWorkloadIdentityAdapter`
 * (common/auth/google-workload-identity.adapter.ts) already verifies on
 * the receiving side for Cloud Scheduler and any other GCP-hosted caller.
 * This is not an invented protocol: any GCP compute workload (GCE, Cloud
 * Run, GKE) can always reach this exact endpoint for its own attached
 * service account, with no extra provisioning beyond what already exists
 * for the workload to run at all.
 *
 * Fails closed (throws) whenever the metadata server is unreachable or
 * refuses the request -- true for every environment this worker currently
 * runs in (this VM, CI, any non-GCP host), and `VoiceApiClient`'s own
 * callers must never treat that failure as "trusted composition
 * unavailable, fall back to fixture success"; it must propagate.
 */
export interface WorkloadIdentityTokenSource {
  /** `signal` (Codex reopen round 5/6, R4-persist residual), when supplied,
   * is forwarded to the metadata-server `fetch` so a turn that is aborted
   * or past its deadline while this call is still outstanding actually
   * cancels it, instead of leaving an unbounded identity-token fetch
   * running regardless of the caller's own cancellation. Never consulted
   * for an already-cached, still-fresh token -- that path never awaits
   * anything. */
  getToken(signal?: AbortSignal): Promise<string>;
}

const DEFAULT_METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const DEFAULT_METADATA_ACCESS_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
/** The GCS XML API authenticates a bearer access token scoped to this --
 * never an audience-bound identity token (`storage.googleapis.com` does
 * not accept one), and never a broader scope than this worker's own
 * recording-object-store reads/writes need. */
const GCS_OBJECT_ACCESS_SCOPE =
  "https://www.googleapis.com/auth/devstorage.read_write";
/** Refresh this long before actual expiry so a caller never races a token
 * that is technically still valid but expires mid-request. */
const TOKEN_REFRESH_SKEW_MS = 30_000;
const FALLBACK_TOKEN_TTL_MS = 3_600_000;
/** Bounded deadline for a metadata-server round trip (UV-REC-002 review
 * finding `1255-rec-002-gcs-stalled-transport-pre-review.json`: neither this
 * fetch nor `GcsObjectStoreClient`'s own XML API fetch previously carried
 * any deadline at all, so a transport that simply never resolves -- a
 * stalled TCP connection, a metadata-server proxy that accepts the
 * connection but never answers -- left the caller's own `await` pending
 * forever instead of ever reaching a concrete failure a retry/caller could
 * evidence. Never consulted for an already-cached, still-fresh token. */
const DEFAULT_METADATA_REQUEST_TIMEOUT_MS = 10_000;

/** Combines a caller-supplied `AbortSignal` (if any) with a fresh bounded
 * deadline, so a request this worker issues always eventually settles --
 * either on the caller's own cancellation or this deadline, whichever comes
 * first -- never on neither. */
function withDeadline(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export interface GoogleMetadataTokenSourceConfig {
  /** The target audience the minted token must assert -- apps/api's own
   * base URL, matched against `allowedTokenAudiences` on the receiving
   * side's registered service-principal entry. */
  audience: string;
  /** Override for tests only; production always uses the real metadata
   * server URL above. */
  metadataIdentityUrl?: string;
  fetchImpl?: typeof fetch;
  /** Override for tests only; production always uses
   * `DEFAULT_METADATA_REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number;
}

function decodeUnverifiedExpiryMs(token: string): number | null {
  // Google's own metadata server already signs this token; this worker
  // never verifies it (that is apps/api's job) -- decoding `exp` here is
  // only a local cache-freshness hint, not a trust decision.
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    ) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export class GoogleMetadataIdentityTokenSource
  implements WorkloadIdentityTokenSource
{
  private cached?: { token: string; expiresAtMs: number };

  constructor(private readonly config: GoogleMetadataTokenSourceConfig) {}

  async getToken(signal?: AbortSignal): Promise<string> {
    const now = Date.now();
    if (this.cached && this.cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS > now) {
      return this.cached.token;
    }
    signal?.throwIfAborted();

    const fetchImpl = this.config.fetchImpl ?? fetch;
    const base =
      this.config.metadataIdentityUrl ?? DEFAULT_METADATA_IDENTITY_URL;
    const url = `${base}?audience=${encodeURIComponent(this.config.audience)}&format=full`;

    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { "Metadata-Flavor": "Google" },
        signal: withDeadline(
          signal,
          this.config.requestTimeoutMs ?? DEFAULT_METADATA_REQUEST_TIMEOUT_MS,
        ),
      });
    } catch (err) {
      throw new Error(
        `Unable to reach the GCP metadata server for workload identity: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `GCP metadata server rejected the workload identity token request (status ${response.status}).`,
      );
    }
    const token = (await response.text()).trim();
    if (!token) {
      throw new Error(
        "GCP metadata server returned an empty workload identity token.",
      );
    }

    const expiresAtMs =
      decodeUnverifiedExpiryMs(token) ?? now + FALLBACK_TOKEN_TTL_MS;
    this.cached = { token, expiresAtMs };
    return token;
  }
}

export interface GoogleMetadataGcsTokenSourceConfig {
  /** Override for tests only; production always uses the real metadata
   * server URL above. */
  metadataAccessTokenUrl?: string;
  fetchImpl?: typeof fetch;
  /** Override for tests only; production always uses
   * `DEFAULT_METADATA_REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number;
}

/**
 * GCS analogue of `GoogleMetadataIdentityTokenSource` above (UV-REC-002) --
 * mints a short-lived OAuth2 access token, scoped to
 * `GCS_OBJECT_ACCESS_SCOPE`, from the same real GCE/Cloud Run metadata
 * server, for `./recording-adapter-factory.ts`'s own `GcsObjectStoreClient`
 * composition (`../recording/gcs-object-store-client.ts`'s
 * `GcsAccessTokenSource`). Deliberately a distinct class rather than a mode
 * switch on `GoogleMetadataIdentityTokenSource`: that class requests an
 * audience-bound identity token for apps/api's own OIDC verification, which
 * `storage.googleapis.com` would simply reject -- the two token kinds share
 * only the metadata-server fetch/cache/fail-closed shape, not a response
 * format (an access token carries `expires_in` seconds, not a decodable
 * `exp` claim). Fails closed (throws) whenever the metadata server is
 * unreachable, refuses the request, or returns no usable token -- the same
 * posture `GoogleMetadataIdentityTokenSource` already documents, for the
 * same reason: this worker must never substitute a silent "proceed without
 * credentials" for a genuinely missing/denied workload identity.
 *
 * The `scopes` query parameter alone is NOT a downscoping guarantee on a
 * plain GCE VM -- Google's own docs
 * (https://docs.cloud.google.com/compute/docs/metadata/querying-metadata#obtain_specific_oauth2_access_tokens,
 * "Obtain specific OAuth2 access tokens") document that Compute Engine
 * still returns a token carrying every scope attached to the VM's service
 * account unless the request ALSO sets `enforce_scopes=true`, which this
 * client now does (UV-REC-002 review finding
 * `1334-rec-002-gce-enforced-scope-contract.json`: a prior round's comment
 * here incorrectly claimed GCE could not restrict the token by request
 * shape at all -- it can, via this exact documented parameter pair). The
 * requested scope must still be a subset of whatever scope list is actually
 * attached to the VM's service account (`infra/gcp/voice-pbx/templates/
 * gce-instance.yaml.template`, outside this task's `write_scopes`) --
 * `enforce_scopes=true` downscopes the returned token to exactly the
 * requested list, it does not widen it; a VM whose attached scopes do not
 * already cover `GCS_OBJECT_ACCESS_SCOPE` will have this request rejected
 * by the metadata server, which this client already treats as a fail-closed
 * error (the `!response.ok` branch below), never a silent fallback.
 */
export class GoogleMetadataGcsAccessTokenSource
  implements GcsAccessTokenSource
{
  private cached?: { token: string; expiresAtMs: number };

  constructor(
    private readonly config: GoogleMetadataGcsTokenSourceConfig = {},
  ) {}

  async getAccessToken(signal?: AbortSignal): Promise<string> {
    const now = Date.now();
    if (this.cached && this.cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS > now) {
      return this.cached.token;
    }
    signal?.throwIfAborted();

    const fetchImpl = this.config.fetchImpl ?? fetch;
    const base =
      this.config.metadataAccessTokenUrl ?? DEFAULT_METADATA_ACCESS_TOKEN_URL;
    const url = `${base}?scopes=${encodeURIComponent(GCS_OBJECT_ACCESS_SCOPE)}&enforce_scopes=true`;

    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: { "Metadata-Flavor": "Google" },
        signal: withDeadline(
          signal,
          this.config.requestTimeoutMs ?? DEFAULT_METADATA_REQUEST_TIMEOUT_MS,
        ),
      });
    } catch (err) {
      throw new Error(
        `Unable to reach the GCP metadata server for a GCS access token: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `GCP metadata server rejected the GCS access token request (status ${response.status}).`,
      );
    }
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = (await response.json()) as typeof body;
    } catch (err) {
      throw new Error(
        `GCP metadata server returned a non-JSON GCS access token response: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const token =
      typeof body.access_token === "string" ? body.access_token.trim() : "";
    if (!token) {
      throw new Error(
        "GCP metadata server returned an empty GCS access token.",
      );
    }

    const ttlMs =
      typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
        ? body.expires_in * 1000
        : FALLBACK_TOKEN_TTL_MS;
    this.cached = { token, expiresAtMs: now + ttlMs };
    return token;
  }
}
