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

export class BankApiHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly apiMessage: string;
  readonly bodyText: string;

  constructor(
    status: number,
    statusText: string,
    bodyText: string,
    code = "UPSTREAM_ERROR",
    apiMessage?: string,
  ) {
    super(`Bank API ${status} ${statusText}: ${bodyText.slice(0, 240)}`);
    this.name = "BankApiHttpError";
    this.status = status;
    this.code = code;
    this.apiMessage = apiMessage || bodyText.slice(0, 240) || statusText;
    this.bodyText = bodyText;
  }
}

function parseApiErrorBody(bodyText: string): {
  code?: string;
  message?: string;
} {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { code?: unknown; message?: unknown };
    };
    return {
      ...(typeof parsed?.error?.code === "string"
        ? { code: parsed.error.code }
        : {}),
      ...(typeof parsed?.error?.message === "string"
        ? { message: parsed.error.message }
        : {}),
    };
  } catch {
    return {};
  }
}

async function unwrap<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const message = await response.text().catch(() => "");
    const parsed = parseApiErrorBody(message);
    throw new BankApiHttpError(
      response.status,
      response.statusText,
      message,
      parsed.code,
      parsed.message,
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

export async function bankApiPost<T>(
  path: string,
  tenantId: string,
  actorId: string,
  role: BankConsoleRole = DEFAULT_BANK_API_ROLE,
  body: unknown,
  options: { idempotencyKey?: string | null } = {},
): Promise<T> {
  const timeoutMs =
    Number(process.env.BANK_API_TIMEOUT_MS) || DEFAULT_API_TIMEOUT_MS;
  const headers = await buildDefaultHeaders(tenantId, actorId, role);
  headers["content-type"] = "application/json";
  if (options.idempotencyKey?.trim()) {
    headers["idempotency-key"] = options.idempotencyKey.trim();
  }
  const response = await fetch(new URL(path, `${resolveServerApiBaseUrl()}/`), {
    method: "POST",
    cache: "no-store",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return unwrap<T>(response);
}

export async function bankApiFetchRaw(
  path: string,
  tenantId: string,
  actorId: string,
  role: BankConsoleRole = DEFAULT_BANK_API_ROLE,
  options: { accept?: string } = {},
): Promise<Response> {
  const timeoutMs =
    Number(process.env.BANK_API_TIMEOUT_MS) || DEFAULT_API_TIMEOUT_MS;
  const headers = await buildDefaultHeaders(tenantId, actorId, role);
  if (options.accept) {
    headers.accept = options.accept;
  }
  return fetch(new URL(path, `${resolveServerApiBaseUrl()}/`), {
    method: "GET",
    cache: "no-store",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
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
