import type { GoogleCloudTokens } from "./google-cloud-object-client";
import { readCloudBody, withCloudDeadline } from "./google-cloud-object-client";

export const DEFAULT_FCM_V1_DEADLINE_MS = 10_000;
export const FCM_V1_MAX_RESPONSE_BYTES = 16 * 1024;

const FCM_ERROR_TYPE = "type.googleapis.com/google.firebase.fcm.v1.FcmError";
const BAD_REQUEST_TYPE = "type.googleapis.com/google.rpc.BadRequest";
const FCM_PROJECT_ID_PATTERN = /^[a-zA-Z0-9-]+$/;
const FCM_MESSAGE_NAME_PATTERN =
  /^projects\/[A-Za-z0-9-]+\/messages\/[A-Za-z0-9%_:.-]+$/;
const SAFE_FCM_ERROR_CODES = new Set([
  "UNREGISTERED",
  "INVALID_ARGUMENT",
  "SENDER_ID_MISMATCH",
  "THIRD_PARTY_AUTH_ERROR",
  "QUOTA_EXCEEDED",
  "UNAVAILABLE",
  "INTERNAL",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "RESOURCE_EXHAUSTED",
]);

export type FcmV1LateValidation = (signal: AbortSignal) => Promise<boolean>;

export interface FcmV1PayloadContext {
  ttlSeconds: number;
  expiresAtEpochSeconds: number;
}

export type FcmV1DeliveryResult =
  | { kind: "accepted"; messageId: string }
  | { kind: "invalid"; errorCode?: string }
  | { kind: "transient"; retryAfterSeconds?: number; errorCode?: string }
  | { kind: "credential_rejected"; errorCode?: string }
  | { kind: "configuration_blocked"; errorCode?: string }
  | { kind: "internal_error" }
  | { kind: "ineligible" }
  | { kind: "expired" };

export interface SendFcmV1MessageParams {
  projectId: string;
  deviceToken: string;
  expiresAtMs: number;
  validateBeforeSend: FcmV1LateValidation;
  buildPayload: (context: FcmV1PayloadContext) => {
    message: Record<string, unknown>;
  };
  tokens: GoogleCloudTokens;
  fetchImpl?: typeof fetch;
  deadlineMs?: number;
}

// Only errors from the trusted application validator cross the transport
// network-error boundary unchanged (including domain context and fence loss).
class LateValidationFailure extends Error {
  constructor(readonly failure: unknown) {
    super("FCM v1 late validation failed");
  }
}

export function isValidFcmProjectId(value: unknown): value is string {
  return typeof value === "string" && FCM_PROJECT_ID_PATTERN.test(value);
}

export function parseFcmRetryAfterSeconds(
  header: string | null,
  status: number,
): number | undefined {
  let retryAfterSeconds: number | undefined;
  if (header) {
    const delay = /^\d+$/.test(header)
      ? Number(header)
      : Math.ceil((Date.parse(header) - Date.now()) / 1000);
    if (Number.isFinite(delay) && delay >= 0) {
      retryAfterSeconds = delay;
    }
  }
  if (status === 429) {
    retryAfterSeconds = Math.max(60, retryAfterSeconds ?? 0);
  }
  return retryAfterSeconds;
}

export function classifyFcmV1Response(
  status: number,
  headers: Headers,
  rawBody: unknown,
  secrets: { deviceToken: string; accessToken: string },
): FcmV1DeliveryResult {
  const parsedBody =
    rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : null;

  if (status === 200) {
    const name = parsedBody?.name;
    return typeof name === "string" &&
      name.length <= 1024 &&
      secrets.deviceToken.length > 0 &&
      !name.includes(secrets.deviceToken) &&
      secrets.accessToken.length > 0 &&
      !name.includes(secrets.accessToken) &&
      FCM_MESSAGE_NAME_PATTERN.test(name)
      ? { kind: "accepted", messageId: name }
      : { kind: "internal_error" };
  }

  const rawError = parsedBody?.error;
  const errorRecord =
    rawError && typeof rawError === "object" && !Array.isArray(rawError)
      ? (rawError as Record<string, unknown>)
      : null;
  const details: Record<string, unknown>[] = Array.isArray(errorRecord?.details)
    ? errorRecord.details.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
  const fcmDetail = details.find((entry) => entry["@type"] === FCM_ERROR_TYPE);
  const fcmCode =
    typeof fcmDetail?.errorCode === "string" ? fcmDetail.errorCode : undefined;
  const statusCode =
    typeof errorRecord?.status === "string" ? errorRecord.status : undefined;
  const rawCode = fcmCode ?? statusCode;
  // Never persist provider text, arbitrary error codes, or echoed tokens.
  const errorCode =
    rawCode && SAFE_FCM_ERROR_CODES.has(rawCode) ? rawCode : `HTTP_${status}`;

  const fields = details
    .filter((entry) => entry["@type"] === BAD_REQUEST_TYPE)
    .flatMap((entry) =>
      Array.isArray(entry.fieldViolations) ? entry.fieldViolations : [],
    );
  const payloadError = fields.some(
    (field) => (field as { field?: unknown } | null)?.field !== "message.token",
  );
  const tokenError = fields.length > 0 && !payloadError;

  if (
    fcmCode === "UNREGISTERED" ||
    fcmCode === "SENDER_ID_MISMATCH" ||
    (status === 404 && statusCode === "UNREGISTERED") ||
    (status === 400 &&
      !payloadError &&
      (fcmCode === "INVALID_ARGUMENT" || tokenError))
  ) {
    return { kind: "invalid", errorCode };
  }
  if (
    status === 401 ||
    status === 403 ||
    fcmCode === "THIRD_PARTY_AUTH_ERROR"
  ) {
    return { kind: "credential_rejected", errorCode };
  }
  if (status === 400 || status === 404) {
    return { kind: "configuration_blocked", errorCode };
  }
  const retryAfterSeconds = parseFcmRetryAfterSeconds(
    headers.get("Retry-After"),
    status,
  );
  return {
    kind: "transient",
    errorCode,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  };
}

/**
 * Shared FCM v1 HTTP transport, deadline enforcement, late pre-send guard,
 * bounded body read, ACK validation, and safe error classification. Contains
 * no passenger- or driver-specific env flags, event names, or copy.
 */
export async function sendFcmV1Message(
  params: SendFcmV1MessageParams,
): Promise<FcmV1DeliveryResult> {
  const {
    projectId,
    deviceToken,
    expiresAtMs,
    validateBeforeSend,
    buildPayload,
    tokens,
    fetchImpl = fetch,
    deadlineMs = DEFAULT_FCM_V1_DEADLINE_MS,
  } = params;

  if (
    !isValidFcmProjectId(projectId) ||
    typeof validateBeforeSend !== "function" ||
    !Number.isFinite(deadlineMs) ||
    deadlineMs <= 0
  ) {
    return { kind: "configuration_blocked" };
  }

  try {
    return await withCloudDeadline(deadlineMs, async (signal) => {
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
        return { kind: "expired" };
      }
      const accessToken = await tokens.accessToken(signal);
      signal.throwIfAborted();
      let eligible: boolean;
      try {
        eligible = await validateBeforeSend(signal);
      } catch (error) {
        throw new LateValidationFailure(error);
      }
      // A deadline can expire while DB/authority validation is outstanding.
      // Its eventual completion must not resume a timed-out send.
      signal.throwIfAborted();
      if (!eligible) {
        return { kind: "ineligible" };
      }
      // Credential acquisition and validation consume the same TTL budget.
      const ttlSeconds = Math.floor((expiresAtMs - Date.now()) / 1000);
      if (ttlSeconds <= 0) {
        return { kind: "expired" };
      }
      const payload = buildPayload({
        ttlSeconds,
        expiresAtEpochSeconds: Math.floor(expiresAtMs / 1000),
      });
      signal.throwIfAborted();
      const response = await fetchImpl(
        `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal,
          redirect: "error",
        },
      );
      const rawBody = await readCloudBody(
        response,
        FCM_V1_MAX_RESPONSE_BYTES,
        signal,
      )
        .then((bytes) => JSON.parse(bytes.toString("utf8")) as unknown)
        .catch(() => null);
      signal.throwIfAborted();
      return classifyFcmV1Response(response.status, response.headers, rawBody, {
        deviceToken,
        accessToken,
      });
    });
  } catch (error) {
    if (error instanceof LateValidationFailure) {
      throw error.failure;
    }
    return { kind: "transient", errorCode: "TRANSPORT_ERROR" };
  }
}
