import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import type { DriverOpsInstructionKind } from "@drts/contracts";
import type { GoogleCloudTokens } from "../../common/google-cloud/google-cloud-object-client";
import { GoogleMetadataTokens } from "../../common/google-cloud/google-cloud-object-client";
import {
  DEFAULT_FCM_V1_DEADLINE_MS,
  isValidFcmProjectId,
  sendFcmV1Message,
  type FcmV1DeliveryResult,
  type FcmV1LateValidation,
} from "../../common/google-cloud/fcm-v1-transport";

export const DRIVER_PUSH_FCM_ENABLED_ENV = "DRIVER_PUSH_FCM_ENABLED";
export const DRIVER_PUSH_FCM_ENABLED_DEFAULT = false as const;
export const DRIVER_PUSH_FCM_PROJECT_ID_ENV = "DRIVER_PUSH_FCM_PROJECT_ID";
export const DRIVER_PUSH_PROVIDER = Symbol("DRIVER_PUSH_PROVIDER");
export const DRIVER_PUSH_CLOUD_DEADLINE_MS = DEFAULT_FCM_V1_DEADLINE_MS;

const MAX_DEVICE_TOKEN_LENGTH = 4096;
const MAX_COLLAPSE_ID_LENGTH = 64;
const DEVICE_TOKEN_PATTERN = /^[\x21-\x7e]+$/;

export type DriverUrgentInstructionKind = Exclude<
  DriverOpsInstructionKind,
  "none" | "sync_failed"
>;

export type DriverUrgentPushEventName =
  `driver.ops_instruction.${DriverUrgentInstructionKind}.v1`;

/**
 * New task offers are not `DriverOpsInstruction`s, so they carry their own
 * kind/event pair next to (never inside) the ops-instruction tables.
 */
export const DRIVER_TASK_OFFER_PUSH_KIND = "task_offered" as const;
export const DRIVER_TASK_OFFER_PUSH_EVENT = "driver.task.offered.v1" as const;
export type DriverTaskOfferPushKind = typeof DRIVER_TASK_OFFER_PUSH_KIND;
export type DriverTaskOfferPushEventName = typeof DRIVER_TASK_OFFER_PUSH_EVENT;
export const DRIVER_TASK_OFFER_PUSH_NOTIFICATION = {
  title: "新任務通知",
  body: "您有一筆新任務待接單，請開啟司機 App 確認",
} as const;

/** A duty acknowledgment of the driver's own SOS; also not an ops instruction. */
export const DRIVER_SOS_ACK_PUSH_KIND = "sos_acknowledged" as const;
export const DRIVER_SOS_ACK_PUSH_EVENT = "driver.sos.acknowledged.v1" as const;
export const DRIVER_SOS_ACK_PUSH_RESOURCE_TYPE = "driver_sos_event" as const;
export const DRIVER_SOS_ACK_PUSH_NOTIFICATION = {
  title: "值班人員已認領 SOS",
  body: "值班人員已認領您的 SOS 通報，請開啟司機 App 查看最新狀態",
} as const;

export const DRIVER_URGENT_PUSH_RESOURCE_TYPES = [
  "driver_task",
  "order",
  "driver_matching_suppression",
  "driver_platform_presence",
  "driver_ops_instruction",
] as const;
export type DriverUrgentPushResourceType =
  (typeof DRIVER_URGENT_PUSH_RESOURCE_TYPES)[number];
/** `driver_sos_event` stays off the shared list: only the SOS kind may use it. */
export type DriverPushResourceType =
  | DriverUrgentPushResourceType
  | typeof DRIVER_SOS_ACK_PUSH_RESOURCE_TYPE;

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

type DriverStandalonePushKind =
  | DriverTaskOfferPushKind
  | typeof DRIVER_SOS_ACK_PUSH_KIND;

/**
 * Kinds outside `DriverOpsInstruction`. Each is pinned to one event name, one
 * resource type, critical severity and one fixed copy.
 */
const STANDALONE_PUSH_BY_KIND: Record<
  DriverStandalonePushKind,
  {
    event: string;
    resourceType: DriverPushResourceType;
    notification: { title: string; body: string };
  }
> = {
  [DRIVER_TASK_OFFER_PUSH_KIND]: {
    event: DRIVER_TASK_OFFER_PUSH_EVENT,
    resourceType: "driver_task",
    notification: DRIVER_TASK_OFFER_PUSH_NOTIFICATION,
  },
  [DRIVER_SOS_ACK_PUSH_KIND]: {
    event: DRIVER_SOS_ACK_PUSH_EVENT,
    resourceType: DRIVER_SOS_ACK_PUSH_RESOURCE_TYPE,
    notification: DRIVER_SOS_ACK_PUSH_NOTIFICATION,
  },
};

export interface DriverUrgentPushMessage {
  notification: {
    title: string;
    body: string;
  };
  data: {
    event_id: string;
    resource_type: DriverPushResourceType;
    resource_id: string;
    instruction_id: string;
    event:
      | DriverUrgentPushEventName
      | DriverTaskOfferPushEventName
      | typeof DRIVER_SOS_ACK_PUSH_EVENT;
    kind: DriverUrgentInstructionKind | DriverStandalonePushKind;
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
export type DriverPushLateValidation = FcmV1LateValidation;

export type DriverPushProviderResult = FcmV1DeliveryResult;

export interface DriverPushProvider {
  isConfigured(): boolean;
  send(
    message: DriverUrgentPushMessage,
    target: DriverPushProviderTarget,
    validateBeforeSend: DriverPushLateValidation,
  ): Promise<DriverPushProviderResult>;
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

function isStandaloneKind(value: unknown): value is DriverStandalonePushKind {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(STANDALONE_PUSH_BY_KIND, value)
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
 * names; delegates transport, deadline, ACK, and error classification to the
 * shared `sendFcmV1Message` helper.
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
      isValidFcmProjectId(process.env[DRIVER_PUSH_FCM_PROJECT_ID_ENV])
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
    if (!data) {
      return { kind: "configuration_blocked" };
    }
    const { kind } = data;
    const standalone = isStandaloneKind(kind)
      ? STANDALONE_PUSH_BY_KIND[kind]
      : null;
    let expectedEvent: string;
    let isAllowedForKind: boolean;
    if (standalone) {
      expectedEvent = standalone.event;
      isAllowedForKind =
        data.severity === "critical" &&
        data.resource_type === standalone.resourceType;
    } else if (isUrgentKind(kind)) {
      expectedEvent = DRIVER_URGENT_PUSH_EVENT_BY_KIND[kind];
      isAllowedForKind =
        isAllowedSeverityForUrgentKind(kind, data.severity) &&
        isAllowedResourceType(data.resource_type);
    } else {
      return { kind: "configuration_blocked" };
    }
    const instructionId = readNonBlankString(data.instruction_id);
    if (
      !instructionId ||
      data.event !== expectedEvent ||
      !isAllowedForKind ||
      !isSafeIdentifier(data.event_id) ||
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
      standalone?.notification ??
      DRIVER_URGENT_PUSH_NOTIFICATION_BY_SEVERITY[data.severity];
    const collapseId = buildCollapseId(instructionId);
    const allowlistedData = buildAllowlistedData(data);

    return sendFcmV1Message({
      projectId,
      deviceToken: target.token,
      expiresAtMs,
      validateBeforeSend,
      tokens: this.tokens,
      fetchImpl: this.fetchImpl,
      deadlineMs: this.deadlineMs,
      buildPayload: ({ ttlSeconds, expiresAtEpochSeconds }) => ({
        message: {
          token: target.token,
          notification: {
            title: notification.title,
            body: notification.body,
          },
          data: allowlistedData,
          android: {
            priority: "high",
            ttl: `${ttlSeconds}s`,
            collapse_key: collapseId,
          },
          apns: {
            headers: {
              "apns-priority": "10",
              "apns-expiration": String(expiresAtEpochSeconds),
              "apns-collapse-id": collapseId,
            },
          },
        },
      }),
    });
  }
}
