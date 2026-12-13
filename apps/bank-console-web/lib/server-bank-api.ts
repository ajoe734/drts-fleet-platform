import "server-only";

import type { ApiListData, ApiSuccessEnvelope } from "@drts/contracts";
import {
  getBankConsoleApiRoleCode,
  getBankConsoleApiScopes,
  type BankConsoleRole,
} from "./session";

// Callers that have not yet been updated to pass the actual signed-in bank
// role (see verifyAuthenticatedIdentityAndRole in ./session) must not fall
// back to the broadest tenant_admin scope set -- that was this module's old
// unconditional default. bank_ops_viewer has no write scopes at all, so
// defaulting to it here can only make an unmigrated call stricter than
// before, never looser.
const DEFAULT_BANK_API_ROLE: BankConsoleRole = "bank_ops_viewer";

const DEFAULT_API_BASE_URL = "http://localhost:3001";
const METADATA_IDENTITY_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";

function resolveServerApiBaseUrl(): string {
  return process.env.DRTS_API_URL || DEFAULT_API_BASE_URL;
}

async function mintMetadataIdentityToken(
  audience: string,
): Promise<string | null> {
  const metadataUrl = new URL(METADATA_IDENTITY_TOKEN_URL);
  metadataUrl.searchParams.set("audience", audience);
  metadataUrl.searchParams.set("format", "full");

  try {
    const response = await fetch(metadataUrl, {
      cache: "no-store",
      headers: { "Metadata-Flavor": "Google" },
    });
    if (!response.ok) {
      return null;
    }
    return response.text();
  } catch {
    return null;
  }
}

async function buildDefaultHeaders(
  tenantId: string,
  actorId: string,
  role: BankConsoleRole,
) {
  const headers: Record<string, string> = {
    "x-actor-type": "tenant_admin",
    "x-actor-id": actorId,
    "x-realm": "tenant",
    "x-tenant-id": tenantId,
    "x-roles": getBankConsoleApiRoleCode(role),
    "x-scopes": getBankConsoleApiScopes(role).join(","),
  };
  const apiUrl = resolveServerApiBaseUrl();
  const protectedAudience = process.env.DRTS_API_AUTH_AUDIENCE?.trim();

  if (protectedAudience) {
    const token = await mintMetadataIdentityToken(protectedAudience);
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
  } else if (apiUrl.includes(".a.run.app")) {
    const token = await mintMetadataIdentityToken(apiUrl);
    if (token) {
      headers["x-serverless-authorization"] = `Bearer ${token}`;
    }
  }

  return headers;
}

const DEFAULT_API_TIMEOUT_MS = 5000;

async function unwrap<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const message = await response.text().catch(() => "");
    throw new Error(
      `Bank API ${response.status} ${response.statusText}: ${message.slice(0, 240)}`,
    );
  }

  try {
    const envelope = (await response.json()) as ApiSuccessEnvelope<T>;
    return envelope?.data;
  } catch (error) {
    throw new Error(
      `Bank API returned invalid JSON: ${error instanceof Error ? error.message : "parse error"}`,
    );
  }
}

export async function bankApiGet<T>(
  path: string,
  tenantId: string,
  actorId: string,
  role: BankConsoleRole = DEFAULT_BANK_API_ROLE,
): Promise<T> {
  const timeoutMs =
    Number(process.env.BANK_API_TIMEOUT_MS) || DEFAULT_API_TIMEOUT_MS;
  const headers = await buildDefaultHeaders(tenantId, actorId, role);
  const response = await fetch(new URL(path, `${resolveServerApiBaseUrl()}/`), {
    cache: "no-store",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return unwrap<T>(response);
}

export async function bankApiGetList<T>(
  path: string,
  tenantId: string,
  actorId: string,
  role: BankConsoleRole = DEFAULT_BANK_API_ROLE,
): Promise<T[]> {
  const data = await bankApiGet<ApiListData<T> | T[]>(
    path,
    tenantId,
    actorId,
    role,
  );
  if (Array.isArray(data)) {
    return data;
  }
  if (data && Array.isArray(data.items)) {
    return data.items;
  }
  return [];
}
