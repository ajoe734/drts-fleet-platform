import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { DriverOpsInstructionKind } from "@drts/contracts";
import type { GoogleCloudTokens } from "../../common/google-cloud/google-cloud-object-client";
import {
  GoogleMetadataTokens,
  readCloudBody,
  withCloudDeadline,
} from "../../common/google-cloud/google-cloud-object-client";

export const DRIVER_PUSH_FCM_ENABLED_ENV = "DRIVER_PUSH_FCM_ENABLED";
export const DRIVER_PUSH_FCM_ENABLED_DEFAULT = false as const;
export const DRIVER_PUSH_FCM_PROJECT_ID_ENV = "DRIVER_PUSH_FCM_PROJECT_ID";
export const DRIVER_PUSH_PROVIDER = Symbol("DRIVER_PUSH_PROVIDER");
export const DRIVER_PUSH_CLOUD_DEADLINE_MS = 10_000;

const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_DEVICE_TOKEN_LENGTH = 4096;
const MAX_COLLAPSE_ID_LENGTH = 64;
const FCM_ERROR_TYPE = "type.googleapis.com/google.firebase.fcm.v1.FcmError";
const BAD_REQUEST_TYPE = "type.googleapis.com/google.rpc.BadRequest";
const DEVICE_TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const PROJECT_ID_PATTERN = /^[a-zA-Z0-9-]+$/;
const FCM_MESSAGE_NAME_PATTERN =
  /^projects\/[A-Za-z0-9-]+\/messages\/[A-Za-z0-9%_:.-]+$/;

const SAFE_CODES = new Set([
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

export type DriverUrgentInstructionKind = Exclude<
  DriverOpsInstructionKind,
  "none" | "sync_failed"
>;

export type DriverUrgentPushEventName =
  `driver.ops_instruction.${DriverUrgentInstructionKind}.v1`;

export const DRIVER_URGENT_PUSH_RESOURCE_TYPES = [
  "driver_task",
  "order",
  "driver_matching_suppression",
  "driver_platform_presence",
  "driver_ops_instruction",
] as const;
export type DriverUrgentPushResourceType =
  (typeof DRIVER_URGENT_PUSH_RESOURCE_TYPES)[number];

export const DRIVER_URGENT_PUSH_EVENT_BY_KIND: Record<
  DriverUrgentInstructionKind,
  DriverUrgentPushEventName
> = {
  incident_hold: "driver.ops_instruction.incident_hold.v1",
  matching_suppressed: "driver.ops_instruction.matching_suppressed.v1",
  reauth_required: "driver.ops_instruction.reauth_required.v1",
  go_offline_required: "driver.ops_instruction.go_offline_required.v1",
  manual_fallback_pending: "driver.ops_instruction.manual_fallback_pending.v1",
  lost_race: "driver.ops_instruction.lost_race.v1",
  cancelled_by_platform: "driver.ops_instruction.cancelled_by_platform.v1",
  proof_required: "driver.ops_instruction.proof_required.v1",
  contact_ops: "driver.ops_instruction.contact_ops.v1",
  device_rebind_required: "driver.ops_instruction.device_rebind_required.v1",
};

export const DRIVER_URGENT_PUSH_NOTIFICATION_BY_SEVERITY: Record<
  "info" | "warning" | "critical",
  { title: string; body: string }
> = {
  critical: {
    title: "緊急營運指示",
    body: "系統已發出緊急營運指示，請立即開啟司機 App 確認",
  },
  warning: {
    title: "重要營運指示",
    body: "您有待處理的營運指示，請開啟司機 App 確認",
  },
  info: {
    title: "即時任務狀態更新",
    body: "您的任務狀態已更新，請開啟司機 App 確認",
  },
};

export interface DriverUrgentPushMessage {
  notification: {
    title: string;
    body: string;
  };
  data: {
    event_id: string;
    resource_type: DriverUrgentPushResourceType;
    resource_id: string;
    instruction_id: string;
    event: DriverUrgentPushEventName;
    kind: DriverUrgentInstructionKind;
    severity: "info" | "warning" | "critical";
    effective_at: string;
    expires_at: string;
    platform_code?: string;
    task_id?: string;
    order_id?: string;
  };
}

export interface DriverPushProviderTarget {
  deviceId: string;
  token: string;
}

/**
 * Server-owned revalidation executed after credential acquisition and before
 * posting to FCM. Returning false skips this device without throwing; domain
 * or persistence failures propagate unchanged across the provider catch.
 */
export type DriverPushLateValidation = (
  signal: AbortSignal,
) => Promise<boolean>;

export type DriverPushProviderResult =
  | { kind: "accepted"; messageId: string }
  | { kind: "invalid"; errorCode?: string }
  | { kind: "transient"; retryAfterSeconds?: number; errorCode?: string }
  | { kind: "credential_rejected"; errorCode?: string }
  | { kind: "configuration_blocked"; errorCode?: string }
  | { kind: "internal_error" }
  | { kind: "ineligible" }
  | { kind: "expired" };

export interface DriverPushProvider {
  isConfigured(): boolean;
  send(
    message: DriverUrgentPushMessage,
    target: DriverPushProviderTarget,
    validateBeforeSend: DriverPushLateValidation,
  ): Promise<DriverPushProviderResult>;
}

// Only errors from the trusted application validator cross the provider's
// network-error boundary unchanged.
class LateValidationFailure extends Error {
  constructor(readonly failure: unknown) {
    super("Driver push late validation failed");
  }
}

function readNonBlankString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const MAX_IDENTIFIER_LENGTH = 128;
const ALLOWED_RESOURCE_TYPES = new Set<string>(
  DRIVER_URGENT_PUSH_RESOURCE_TYPES,
);

function isUrgentKind(value: unknown): value is DriverUrgentInstructionKind {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(
      DRIVER_URGENT_PUSH_EVENT_BY_KIND,
      value,
    )
  );
}

function isAllowedResourceType(
  value: unknown,
): value is DriverUrgentPushResourceType {
  return typeof value === "string" && ALLOWED_RESOURCE_TYPES.has(value);
}

function isSafeIdentifier(
  value: unknown,
  maxLen: number = MAX_IDENTIFIER_LENGTH,
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLen &&
    value.trim() === value &&
    DEVICE_TOKEN_PATTERN.test(value)
  );
}

export function isAllowedSeverityForUrgentKind(
  kind: DriverUrgentInstructionKind,
  severity: unknown,
): severity is "info" | "warning" | "critical" {
  if (kind === "lost_race") {
    return (
      severity === "info" || severity === "warning" || severity === "critical"
    );
  }
  if (
    kind === "proof_required" ||
    kind === "cancelled_by_platform" ||
    kind === "reauth_required"
  ) {
    return severity === "warning" || severity === "critical";
  }
  return severity === "critical";
}

function isValidDeviceToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= MAX_DEVICE_TOKEN_LENGTH &&
    DEVICE_TOKEN_PATTERN.test(token)
  );
}

function buildCollapseId(instructionId: string): string {
  if (
    instructionId.length <= MAX_COLLAPSE_ID_LENGTH &&
    DEVICE_TOKEN_PATTERN.test(instructionId)
  ) {
    return instructionId;
  }
  const digest = createHash("sha256").update(instructionId).digest("hex");
  return `inst:${digest.slice(0, MAX_COLLAPSE_ID_LENGTH - 5)}`;
}

function buildAllowlistedData(
  data: DriverUrgentPushMessage["data"],
): Record<string, string> {
  const result: Record<string, string> = {
    event_id: data.event_id,
    resource_type: data.resource_type,
    resource_id: data.resource_id,
    instruction_id: data.instruction_id.trim(),
    event: data.event,
    kind: data.kind,
    severity: data.severity,
    effective_at: data.effective_at,
    expires_at: data.expires_at,
  };
  const platformCode = readNonBlankString(data.platform_code);
  if (platformCode) {
    result.platform_code = platformCode;
  }
  const taskId = readNonBlankString(data.task_id);
  if (taskId) {
    result.task_id = taskId;
  }
  const orderId = readNonBlankString(data.order_id);
  if (orderId) {
    result.order_id = orderId;
  }
  return result;
}

/**
 * Default-off FCM v1 provider dedicated to driver urgent ops instructions.
 * Isolated from passenger push flags (`PASSENGER_PUSH_*`) and passenger event
 * names; reuses shared Google Cloud token, deadline, and bounded body helpers.
 */
@Injectable()
export class FcmDriverPushProvider implements DriverPushProvider {
  constructor(
    private readonly tokens: GoogleCloudTokens = new GoogleMetadataTokens(),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly deadlineMs: number = DRIVER_PUSH_CLOUD_DEADLINE_MS,
  ) {}

  isConfigured(): boolean {
    return (
      process.env[DRIVER_PUSH_FCM_ENABLED_ENV] === "true" &&
      PROJECT_ID_PATTERN.test(process.env[DRIVER_PUSH_FCM_PROJECT_ID_ENV] ?? "")
    );
  }

  async send(
    message: DriverUrgentPushMessage,
    target: DriverPushProviderTarget,
    validateBeforeSend: DriverPushLateValidation,
  ): Promise<DriverPushProviderResult> {
    if (!this.isConfigured()) {
      return { kind: "configuration_blocked" };
    }
    if (typeof validateBeforeSend !== "function") {
      return { kind: "configuration_blocked" };
    }
    if (
      !target ||
      !readNonBlankString(target.deviceId) ||
      !isValidDeviceToken(target.token)
    ) {
      return { kind: "invalid", errorCode: "INVALID_ARGUMENT" };
    }
    const data = message?.data;
    if (!data || !isUrgentKind(data.kind)) {
      return { kind: "configuration_blocked" };
    }
    const expectedEvent = DRIVER_URGENT_PUSH_EVENT_BY_KIND[data.kind];
    const instructionId = readNonBlankString(data.instruction_id);
    if (
      !instructionId ||
      data.event !== expectedEvent ||
      !isAllowedSeverityForUrgentKind(data.kind, data.severity) ||
      !isSafeIdentifier(data.event_id) ||
      !isAllowedResourceType(data.resource_type) ||
      !isSafeIdentifier(data.resource_id)
    ) {
      return { kind: "configuration_blocked" };
    }
    const effectiveAtMs = Date.parse(data.effective_at);
    const expiresAtMs = Date.parse(data.expires_at);
    if (!Number.isFinite(effectiveAtMs) || !Number.isFinite(expiresAtMs)) {
      return { kind: "configuration_blocked" };
    }

    const projectId = process.env[DRIVER_PUSH_FCM_PROJECT_ID_ENV]!;
    const notification =
      DRIVER_URGENT_PUSH_NOTIFICATION_BY_SEVERITY[data.severity];
    const collapseId = buildCollapseId(instructionId);
    const allowlistedData = buildAllowlistedData(data);

    try {
      return await withCloudDeadline(this.deadlineMs, async (signal) => {
        if (expiresAtMs <= Date.now()) {
          return { kind: "expired" };
        }
        const accessToken = await this.tokens.accessToken(signal);
        signal.throwIfAborted();
        let eligible: boolean;
        try {
          eligible = await validateBeforeSend(signal);
        } catch (error) {
          throw new LateValidationFailure(error);
        }
        // A deadline can expire while DB/authority validation is in flight.
        signal.throwIfAborted();
        if (!eligible) {
          return { kind: "ineligible" };
        }
        // Credential acquisition and validation consume the same TTL budget.
        const ttl = Math.floor((expiresAtMs - Date.now()) / 1000);
        if (ttl <= 0) {
          return { kind: "expired" };
        }
        const payload = {
          message: {
            token: target.token,
            notification: {
              title: notification.title,
              body: notification.body,
            },
            data: allowlistedData,
            android: {
              priority: "high",
              ttl: `${ttl}s`,
              collapse_key: collapseId,
            },
            apns: {
              headers: {
                "apns-priority": "10",
                "apns-expiration": String(Math.floor(expiresAtMs / 1000)),
                "apns-collapse-id": collapseId,
              },
            },
          },
        };
        const response = await this.fetchImpl(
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
        const body = await readCloudBody(response, MAX_RESPONSE_BYTES, signal)
          .then((bytes) => JSON.parse(bytes.toString("utf8")) as unknown)
          .catch(() => null);
        const parsedBody =
          body && typeof body === "object" && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : null;
        if (response.status === 200) {
          const name = parsedBody?.name;
          return typeof name === "string" &&
            name.length <= 1024 &&
            !name.includes(target.token) &&
            !name.includes(accessToken) &&
            FCM_MESSAGE_NAME_PATTERN.test(name)
            ? { kind: "accepted", messageId: name }
            : { kind: "internal_error" };
        }
        const rawError = parsedBody?.error;
        const errorRecord =
          rawError && typeof rawError === "object" && !Array.isArray(rawError)
            ? (rawError as Record<string, unknown>)
            : null;
        const details: Record<string, unknown>[] = Array.isArray(
          errorRecord?.details,
        )
          ? errorRecord.details.filter(
              (entry): entry is Record<string, unknown> =>
                Boolean(entry) &&
                typeof entry === "object" &&
                !Array.isArray(entry),
            )
          : [];
        const fcmDetail = details.find(
          (entry) => entry["@type"] === FCM_ERROR_TYPE,
        );
        const fcmCode =
          typeof fcmDetail?.errorCode === "string"
            ? fcmDetail.errorCode
            : undefined;
        const statusCode =
          typeof errorRecord?.status === "string"
            ? errorRecord.status
            : undefined;
        const rawCode = fcmCode ?? statusCode;
        // Never persist provider text, arbitrary error codes, or echoed tokens.
        const errorCode =
          rawCode && SAFE_CODES.has(rawCode)
            ? rawCode
            : `HTTP_${response.status}`;
        const fields = details
          .filter((entry) => entry["@type"] === BAD_REQUEST_TYPE)
          .flatMap((entry) =>
            Array.isArray(entry.fieldViolations) ? entry.fieldViolations : [],
          );
        const payloadError = fields.some(
          (field) =>
            (field as { field?: unknown } | null)?.field !== "message.token",
        );
        const tokenError = fields.length > 0 && !payloadError;
        if (
          fcmCode === "UNREGISTERED" ||
          fcmCode === "SENDER_ID_MISMATCH" ||
          (response.status === 404 && statusCode === "UNREGISTERED") ||
          (response.status === 400 &&
            !payloadError &&
            (fcmCode === "INVALID_ARGUMENT" || tokenError))
        ) {
          return { kind: "invalid", errorCode };
        }
        if (
          response.status === 401 ||
          response.status === 403 ||
          fcmCode === "THIRD_PARTY_AUTH_ERROR"
        ) {
          return { kind: "credential_rejected", errorCode };
        }
        if (response.status === 400 || response.status === 404) {
          return { kind: "configuration_blocked", errorCode };
        }
        const retryAfterHeader = response.headers.get("Retry-After");
        let retryAfterSeconds: number | undefined;
        if (retryAfterHeader) {
          const delay = /^\d+$/.test(retryAfterHeader)
            ? Number(retryAfterHeader)
            : Math.ceil((Date.parse(retryAfterHeader) - Date.now()) / 1000);
          if (Number.isFinite(delay) && delay >= 0) {
            retryAfterSeconds = delay;
          }
        }
        if (response.status === 429) {
          retryAfterSeconds = Math.max(60, retryAfterSeconds ?? 0);
        }
        return {
          kind: "transient",
          errorCode,
          ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        };
      });
    } catch (error) {
      if (error instanceof LateValidationFailure) {
        throw error.failure;
      }
      return { kind: "transient", errorCode: "TRANSPORT_ERROR" };
    }
  }
}
