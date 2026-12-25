import { createHash } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type {
  DriverOpsInstruction,
  DriverOpsInstructionKind,
  PlatformPresenceRecord,
} from "@drts/contracts";
import { withCloudDeadline } from "../../common/google-cloud/google-cloud-object-client";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { DriverProfileService } from "./driver-profile.service";
import {
  DRIVER_PUSH_CLOUD_DEADLINE_MS,
  DRIVER_PUSH_FCM_ENABLED_ENV,
  DRIVER_PUSH_PROVIDER,
  DRIVER_SOS_ACK_PUSH_EVENT,
  DRIVER_SOS_ACK_PUSH_KIND,
  DRIVER_SOS_ACK_PUSH_NOTIFICATION,
  DRIVER_SOS_ACK_PUSH_RESOURCE_TYPE,
  DRIVER_TASK_OFFER_PUSH_EVENT,
  DRIVER_TASK_OFFER_PUSH_KIND,
  DRIVER_TASK_OFFER_PUSH_NOTIFICATION,
  DRIVER_URGENT_PUSH_EVENT_BY_KIND,
  DRIVER_URGENT_PUSH_NOTIFICATION_BY_SEVERITY,
  isAllowedSeverityForUrgentKind,
  type DriverPushProvider,
  type DriverPushProviderResult,
  type DriverPushResourceType,
  type DriverUrgentInstructionKind,
  type DriverUrgentPushMessage,
  type DriverUrgentPushResourceType,
} from "./driver-push.provider";

export const DRIVER_PUSH_TARGET_RESOLVER = Symbol(
  "DRIVER_PUSH_TARGET_RESOLVER",
);
export const DRIVER_PUSH_INSTRUCTION_RESOLVER = Symbol(
  "DRIVER_PUSH_INSTRUCTION_RESOLVER",
);

export const DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS = 300;
const MIN_URGENT_INSTRUCTION_TTL_SECONDS = 1;
const MAX_URGENT_INSTRUCTION_TTL_SECONDS = 3600;
const PRESENCE_HEARTBEAT_STALE_MS = 5 * 60 * 1000;
const MAX_DEVICE_TOKEN_LENGTH = 4096;
const MAX_IDENTIFIER_LENGTH = 128;
const DEVICE_TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const SUPPRESSION_INSTRUCTION_PREFIX = "inst:suppression:";

const URGENT_KIND_MAP: Record<
  DriverOpsInstructionKind,
  DriverUrgentInstructionKind | null
> = {
  none: null,
  sync_failed: null,
  lost_race: "lost_race",
  proof_required: "proof_required",
  incident_hold: "incident_hold",
  cancelled_by_platform: "cancelled_by_platform",
  reauth_required: "reauth_required",
  matching_suppressed: "matching_suppressed",
  go_offline_required: "go_offline_required",
  manual_fallback_pending: "manual_fallback_pending",
  contact_ops: "contact_ops",
  device_rebind_required: "device_rebind_required",
};

const TASK_SCOPED_URGENT_KINDS = new Set<DriverUrgentInstructionKind>([
  "lost_race",
  "proof_required",
  "cancelled_by_platform",
]);

export interface DriverPushDeviceBindingAuthority {
  bindingId: string;
  deviceId: string;
  status: "active" | "revoked";
  revokedAt: string | null;
}

export interface DriverPushDeviceTarget {
  driverId: string;
  bindingId: string;
  deviceId: string;
  token: string;
  status: "active" | "revoked" | "invalidated";
  platform?: "ios" | "android";
  tokenSha256?: string;
  binding?: DriverPushDeviceBindingAuthority;
}

export interface DriverPushValidatedDeviceTarget extends DriverPushDeviceTarget {
  binding: DriverPushDeviceBindingAuthority;
}

export interface DriverPushDeviceInvalidationEvent {
  driverId: string;
  bindingId: string;
  deviceId: string;
  tokenSha256: string;
  reason: "provider_invalid";
  errorCode: string;
}

export interface DriverPushDeviceTargetResolver {
  resolveActiveTargets(
    driverId: string,
    signal?: AbortSignal,
  ): Promise<readonly DriverPushDeviceTarget[]>;
  findTargetForValidation(
    driverId: string,
    deviceId: string,
    bindingId: string,
    signal?: AbortSignal,
  ): Promise<DriverPushValidatedDeviceTarget | null>;
  invalidateTarget?(event: DriverPushDeviceInvalidationEvent): Promise<void>;
}

export interface DriverPushInstructionStateQuery {
  driverId: string;
  instructionId: string;
  kind: DriverOpsInstructionKind;
  platformCode: string | null;
  taskId: string | null;
  orderId: string | null;
  effectiveAt?: string | undefined;
  expiresAt?: string | null | undefined;
}

export interface DriverPushInstructionStateSnapshot {
  instruction: DriverOpsInstruction | null;
  presences?: readonly PlatformPresenceRecord[] | undefined;
  eventOccurredAt?: string | null | undefined;
}

export interface DriverPushInstructionStateResolver {
  resolveCurrentInstructionState(
    query: DriverPushInstructionStateQuery,
    signal?: AbortSignal,
  ): Promise<DriverPushInstructionStateSnapshot | null>;
}

export interface EvaluateUrgentDriverOpsInstructionOptions {
  nowMs?: number | undefined;
  defaultTtlSeconds?: number | undefined;
  presences?: readonly PlatformPresenceRecord[] | undefined;
  eventId?: string | undefined;
  eventOccurredAt?: string | null | undefined;
}

export interface SendDriverUrgentInstructionCommand {
  driverId: string;
  instruction: DriverOpsInstruction;
  eventId?: string;
  resolveLatestInstruction?: (
    query: DriverPushInstructionStateQuery,
    signal?: AbortSignal,
  ) => Promise<DriverPushInstructionStateSnapshot | null>;
  revalidateInstruction?: (
    instruction: DriverOpsInstruction,
    signal: AbortSignal,
  ) => Promise<boolean>;
  onDeviceInvalidated?: (
    event: DriverPushDeviceInvalidationEvent,
  ) => Promise<void>;
  requestId?: string;
  defaultTtlSeconds?: number;
}

export type DriverPushDeliveryRejectionReason =
  | "configuration_blocked"
  | "device_authority_unavailable"
  | "instruction_authority_unavailable"
  | "credential_rejected"
  | "invalid_driver_identity"
  | "driver_identity_mismatch"
  | "instruction_not_eligible"
  | "instruction_not_yet_effective"
  | "instruction_expired"
  | "no_active_device"
  | "ineligible_before_send"
  | "provider_transient_error"
  | "provider_internal_error";

export type DriverPushDeviceOutcome = {
  deviceId: string;
  bindingId: string;
  kind:
    | DriverPushProviderResult["kind"]
    | "device_owner_mismatch"
    | "device_inactive"
    | "device_token_invalid"
    | "device_token_mismatch"
    | "device_binding_inactive";
  messageId: string | null;
  errorCode: string | null;
};

export interface DriverPushDeliveryResult {
  status: "accepted" | "rejected" | "blocked" | "failed";
  reason: DriverPushDeliveryRejectionReason | null;
  instructionId: string | null;
  eventId: string | null;
  resourceType: DriverPushResourceType | null;
  resourceId: string | null;
  driverId: string | null;
  event: DriverUrgentPushMessage["data"]["event"] | null;
  acceptedMessageIds: string[];
  outcomes: DriverPushDeviceOutcome[];
  invalidatedDevices: DriverPushDeviceInvalidationEvent[];
  retryAfterSeconds?: number;
}

export type UrgentInstructionEvaluation =
  | {
      eligible: true;
      message: DriverUrgentPushMessage;
      expiresAtMs: number;
    }
  | {
      eligible: false;
      reason:
        | "instruction_not_eligible"
        | "instruction_not_yet_effective"
        | "instruction_expired";
    };

/** Server-owned facts of one committed task offer (assignment). */
export interface DriverTaskOfferSnapshot {
  driverId: string;
  taskId: string;
  orderId: string;
  assignmentId: string;
  /** The assignment creation time; it keys the event id, never `Date.now()`. */
  assignedAt: string;
  acceptanceDeadline: string;
}

export interface SendDriverTaskOfferCommand extends DriverTaskOfferSnapshot {
  /**
   * Re-reads the persisted offer. Must return null unless the task is still
   * awaiting acceptance for this driver and assignment.
   */
  resolveLatestOffer: (
    signal?: AbortSignal,
  ) => Promise<DriverTaskOfferSnapshot | null>;
  onDeviceInvalidated?: (
    event: DriverPushDeviceInvalidationEvent,
  ) => Promise<void>;
  requestId?: string;
}

/**
 * Server-owned facts of one committed SOS duty acknowledgment. The duty actor
 * is deliberately absent: the caller compares it, the push never carries it.
 */
export interface DriverSosAcknowledgementSnapshot {
  driverId: string;
  sosEventId: string;
  /** The committed acknowledgment time; it keys the event id and the expiry. */
  acknowledgedAt: string;
}

export interface SendDriverSosAcknowledgementCommand extends DriverSosAcknowledgementSnapshot {
  /**
   * Re-reads the persisted SOS event. Must return null unless this same
   * acknowledgment still stands and the event is still open.
   */
  resolveLatestAcknowledgement: (
    signal?: AbortSignal,
  ) => Promise<DriverSosAcknowledgementSnapshot | null>;
  requestId?: string;
}

export type UrgentRecheckOutcome =
  | {
      status: "eligible";
      snapshot: { presences?: readonly PlatformPresenceRecord[] | undefined };
    }
  | { status: "expired" }
  | { status: "ineligible" };

// Only errors from trusted application validators cross the pre-credential
// deadline boundary unchanged (preserving domain context and fence loss).
class PreCredentialValidationFailure extends Error {
  constructor(readonly failure: unknown) {
    super("Driver push pre-credential validation failed");
  }
}

function readNonBlankString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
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

function toSafeResourceId(rawId: string): string {
  if (isSafeIdentifier(rawId)) {
    return rawId;
  }
  return `res:${sha256Hex(rawId).slice(0, 32)}`;
}

function isValidDeviceToken(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= MAX_DEVICE_TOKEN_LENGTH &&
    DEVICE_TOKEN_PATTERN.test(token)
  );
}

function clampDefaultTtlSeconds(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS;
  }
  return Math.min(
    MAX_URGENT_INSTRUCTION_TTL_SECONDS,
    Math.max(MIN_URGENT_INSTRUCTION_TTL_SECONDS, Math.floor(value)),
  );
}

function parseIsoMs(value: unknown): number | null {
  const raw = readNonBlankString(value);
  if (!raw) {
    return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function parseOptionalIsoMs(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  const raw = readNonBlankString(value);
  if (!raw) {
    return Number.NaN;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function isActiveBindingAuthority(
  binding: unknown,
  expectedBindingId: string,
  expectedDeviceId: string,
): binding is DriverPushDeviceBindingAuthority {
  if (!binding || typeof binding !== "object") {
    return false;
  }
  const candidate = binding as Record<string, unknown>;
  return (
    readNonBlankString(candidate.bindingId) === expectedBindingId &&
    readNonBlankString(candidate.deviceId) === expectedDeviceId &&
    candidate.status === "active" &&
    candidate.revokedAt === null
  );
}

function hasOnlinePresenceForReauth(
  driverId: string,
  platformCode: string | null,
  presences: readonly PlatformPresenceRecord[] | undefined,
  nowMs: number,
): boolean {
  if (!Array.isArray(presences) || presences.length === 0) {
    return false;
  }
  return presences.some((presence) => {
    if (!presence || typeof presence !== "object") {
      return false;
    }
    if (readNonBlankString(presence.driverId) !== driverId) {
      return false;
    }
    if (platformCode && presence.platformCode !== platformCode) {
      return false;
    }
    if (!readNonBlankString(presence.accountId)) {
      return false;
    }
    if (presence.status !== "online" && presence.status !== "busy") {
      return false;
    }
    if (
      presence.bindingState === "not_bound" ||
      presence.bindingState === "bound_offline"
    ) {
      return false;
    }
    const lastHeartbeatRaw = readNonBlankString(presence.lastHeartbeatAt);
    if (!lastHeartbeatRaw) {
      return false;
    }
    const lastHeartbeatMs = Date.parse(lastHeartbeatRaw);
    if (
      !Number.isFinite(lastHeartbeatMs) ||
      nowMs - lastHeartbeatMs > PRESENCE_HEARTBEAT_STALE_MS
    ) {
      return false;
    }
    return true;
  });
}

function resolveUrgentInstructionResource(
  instruction: DriverOpsInstruction,
  instructionId: string,
  platformCode: string | null,
  taskId: string | null,
  orderId: string | null,
): { resourceType: DriverUrgentPushResourceType; resourceId: string } {
  if (taskId) {
    return {
      resourceType: "driver_task",
      resourceId: toSafeResourceId(taskId),
    };
  }
  if (orderId) {
    return { resourceType: "order", resourceId: toSafeResourceId(orderId) };
  }
  if (instructionId.startsWith(SUPPRESSION_INSTRUCTION_PREFIX)) {
    const suppressionId = readNonBlankString(
      instructionId.slice(SUPPRESSION_INSTRUCTION_PREFIX.length),
    );
    if (suppressionId) {
      return {
        resourceType: "driver_matching_suppression",
        resourceId: toSafeResourceId(suppressionId),
      };
    }
  }
  if (platformCode) {
    return {
      resourceType: "driver_platform_presence",
      resourceId: toSafeResourceId(`platform:${platformCode}`),
    };
  }
  // Never derive driver push resource IDs from CrossAppResourceLink targets,
  // which only reference management-only surfaces.
  return {
    resourceType: "driver_ops_instruction",
    resourceId: toSafeResourceId(instructionId),
  };
}

function emptyDeliveryResult(
  status: DriverPushDeliveryResult["status"],
  reason: DriverPushDeliveryRejectionReason,
  driverId: string | null,
  instructionId: string | null,
): DriverPushDeliveryResult {
  return {
    status,
    reason,
    instructionId,
    eventId: null,
    resourceType: null,
    resourceId: null,
    driverId,
    event: null,
    acceptedMessageIds: [],
    outcomes: [],
    invalidatedDevices: [],
  };
}

/**
 * Pure server-side eligibility & wire-message builder for formal
 * `DriverOpsInstruction` records aligned with product amendment §4 L129-142
 * and notification inbox contract §4 L98. Never maps driver instructions onto
 * passenger events and never copies free-form `instruction.message` text
 * onto push payloads.
 */
export function evaluateUrgentDriverOpsInstruction(
  instruction: DriverOpsInstruction | null | undefined,
  optionsOrNowMs:
    | number
    | EvaluateUrgentDriverOpsInstructionOptions = Date.now(),
  defaultTtlSecondsArg?: number,
): UrgentInstructionEvaluation {
  const options: EvaluateUrgentDriverOpsInstructionOptions =
    typeof optionsOrNowMs === "number"
      ? {
          nowMs: optionsOrNowMs,
          ...(defaultTtlSecondsArg !== undefined
            ? { defaultTtlSeconds: defaultTtlSecondsArg }
            : {}),
        }
      : optionsOrNowMs;
  const nowMs = options.nowMs ?? Date.now();
  const defaultTtlSeconds =
    options.defaultTtlSeconds ??
    defaultTtlSecondsArg ??
    DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS;

  if (!instruction || typeof instruction !== "object") {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  const instructionId = readNonBlankString(instruction.instructionId);
  const driverId = readNonBlankString(instruction.driverId);
  if (!instructionId || !driverId) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  const urgentKind = URGENT_KIND_MAP[instruction.kind];
  if (!urgentKind) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  if (!isAllowedSeverityForUrgentKind(urgentKind, instruction.severity)) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }

  const platformCode = readNonBlankString(instruction.platformCode);
  const taskId = readNonBlankString(instruction.taskId);
  const orderId = readNonBlankString(instruction.orderId);

  if (TASK_SCOPED_URGENT_KINDS.has(urgentKind) && !taskId && !orderId) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  if (
    urgentKind === "reauth_required" &&
    !hasOnlinePresenceForReauth(
      driverId,
      platformCode,
      options.presences,
      nowMs,
    )
  ) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }

  const effectiveAtMs = parseIsoMs(instruction.effectiveAt);
  if (effectiveAtMs === null) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  if (effectiveAtMs > nowMs) {
    return { eligible: false, reason: "instruction_not_yet_effective" };
  }

  const eventOccurredAtMs = parseOptionalIsoMs(options.eventOccurredAt);
  if (eventOccurredAtMs !== null && !Number.isFinite(eventOccurredAtMs)) {
    return { eligible: false, reason: "instruction_not_eligible" };
  }
  if (eventOccurredAtMs !== null && eventOccurredAtMs > nowMs) {
    return { eligible: false, reason: "instruction_not_yet_effective" };
  }

  let sourceExpiresAtMs: number | null = null;
  let expiresAtMs: number;
  if (instruction.expiresAt !== undefined && instruction.expiresAt !== null) {
    const parsedExpiresMs = parseOptionalIsoMs(instruction.expiresAt);
    if (
      parsedExpiresMs === null ||
      !Number.isFinite(parsedExpiresMs) ||
      parsedExpiresMs <= effectiveAtMs ||
      parsedExpiresMs <= nowMs
    ) {
      return { eligible: false, reason: "instruction_expired" };
    }
    sourceExpiresAtMs = parsedExpiresMs;
    expiresAtMs = Math.min(
      parsedExpiresMs,
      nowMs + MAX_URGENT_INSTRUCTION_TTL_SECONDS * 1000,
    );
  } else {
    const ttlMs = clampDefaultTtlSeconds(defaultTtlSeconds) * 1000;
    if (urgentKind === "proof_required") {
      if (eventOccurredAtMs !== null) {
        expiresAtMs = eventOccurredAtMs + ttlMs;
        if (expiresAtMs <= nowMs) {
          return { eligible: false, reason: "instruction_expired" };
        }
      } else {
        // Active proof_pending state uses trip startedAt/acceptedAt as
        // effectiveAt and carries no explicit expiresAt; treat an undated
        // active proof_pending instruction without eventOccurredAt as live.
        expiresAtMs = nowMs + ttlMs;
      }
    } else {
      expiresAtMs = effectiveAtMs + ttlMs;
      if (expiresAtMs <= nowMs) {
        return { eligible: false, reason: "instruction_expired" };
      }
    }
  }

  const effectiveAtIso = new Date(effectiveAtMs).toISOString();
  const expiresAtIso = new Date(expiresAtMs).toISOString();
  const sourceExpiresAtIso =
    sourceExpiresAtMs !== null
      ? new Date(sourceExpiresAtMs).toISOString()
      : null;
  const eventOccurredAtIso =
    eventOccurredAtMs !== null
      ? new Date(eventOccurredAtMs).toISOString()
      : null;
  const { resourceType, resourceId } = resolveUrgentInstructionResource(
    instruction,
    instructionId,
    platformCode,
    taskId,
    orderId,
  );

  let eventId: string;
  if (options.eventId !== undefined) {
    if (!isSafeIdentifier(options.eventId)) {
      return { eligible: false, reason: "instruction_not_eligible" };
    }
    eventId = options.eventId;
  } else {
    // Derive event_id strictly from stable event-source attributes, never
    // from nowMs or the per-attempt transport TTL cap.
    eventId = `evt:${sha256Hex(
      JSON.stringify([
        instructionId,
        urgentKind,
        resourceType,
        resourceId,
        effectiveAtIso,
        sourceExpiresAtIso,
        ...(eventOccurredAtIso ? [eventOccurredAtIso] : []),
      ]),
    ).slice(0, 32)}`;
  }

  const event = DRIVER_URGENT_PUSH_EVENT_BY_KIND[urgentKind];
  const notification =
    DRIVER_URGENT_PUSH_NOTIFICATION_BY_SEVERITY[instruction.severity];

  const data: DriverUrgentPushMessage["data"] = {
    event_id: eventId,
    resource_type: resourceType,
    resource_id: resourceId,
    instruction_id: instructionId,
    event,
    kind: urgentKind,
    severity: instruction.severity,
    effective_at: effectiveAtIso,
    expires_at: expiresAtIso,
    ...(platformCode ? { platform_code: platformCode } : {}),
    ...(taskId ? { task_id: taskId } : {}),
    ...(orderId ? { order_id: orderId } : {}),
  };

  return {
    eligible: true,
    expiresAtMs,
    message: {
      notification: {
        title: notification.title,
        body: notification.body,
      },
      data,
    },
  };
}

interface ExpectedInstructionIdentity {
  driverId: string;
  instructionId: string;
  kind: DriverOpsInstructionKind;
  severity: DriverOpsInstruction["severity"];
  platformCode: string | null;
  taskId: string | null;
  orderId: string | null;
  effectiveAtMs: number;
  expiresAtMs: number | null;
}

function matchesExpectedInstruction(
  candidate: DriverOpsInstruction | null | undefined,
  expected: ExpectedInstructionIdentity,
): candidate is DriverOpsInstruction {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const candidateEffectiveAtMs = parseIsoMs(candidate.effectiveAt);
  if (candidateEffectiveAtMs !== expected.effectiveAtMs) {
    return false;
  }
  const candidateExpiresAtMs = parseOptionalIsoMs(candidate.expiresAt);
  if (expected.expiresAtMs === null) {
    if (candidateExpiresAtMs !== null) {
      return false;
    }
  } else if (
    candidateExpiresAtMs === null ||
    !Number.isFinite(candidateExpiresAtMs) ||
    candidateExpiresAtMs !== expected.expiresAtMs
  ) {
    return false;
  }
  return (
    readNonBlankString(candidate.driverId) === expected.driverId &&
    readNonBlankString(candidate.instructionId) === expected.instructionId &&
    candidate.kind === expected.kind &&
    candidate.severity === expected.severity &&
    readNonBlankString(candidate.platformCode) === expected.platformCode &&
    readNonBlankString(candidate.taskId) === expected.taskId &&
    readNonBlankString(candidate.orderId) === expected.orderId
  );
}

/**
 * Default-off delivery service for urgent driver `DriverOpsInstruction` push
 * notifications. Requires server-side device target authority, profile binding
 * authority, and live instruction state authority both before credential IO and
 * again inside the provider's late pre-send validation hook. Caller arguments
 * can never substitute for authoritative device or binding lookup.
 */
@Injectable()
export class DriverPushService {
  constructor(
    @Inject(DRIVER_PUSH_PROVIDER)
    private readonly provider: DriverPushProvider,
    @Optional()
    @Inject(DriverProfileService)
    private readonly driverProfileService?: DriverProfileService,
    @Optional()
    @Inject(AuditNotificationService)
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    @Inject(DRIVER_PUSH_TARGET_RESOLVER)
    private readonly targetResolver?: DriverPushDeviceTargetResolver,
    @Optional()
    @Inject(DRIVER_PUSH_INSTRUCTION_RESOLVER)
    private readonly instructionResolver?: DriverPushInstructionStateResolver,
  ) {}

  isEnabled(): boolean {
    return (
      process.env[DRIVER_PUSH_FCM_ENABLED_ENV] === "true" &&
      this.provider.isConfigured()
    );
  }

  private hasDeviceAuthority(): boolean {
    return Boolean(
      this.driverProfileService &&
      this.targetResolver &&
      typeof this.targetResolver.resolveActiveTargets === "function" &&
      typeof this.targetResolver.findTargetForValidation === "function",
    );
  }

  private hasInstructionAuthority(
    command: SendDriverUrgentInstructionCommand,
  ): boolean {
    return Boolean(
      (this.instructionResolver &&
        typeof this.instructionResolver.resolveCurrentInstructionState ===
          "function") ||
      typeof command.resolveLatestInstruction === "function",
    );
  }

  private async resolveAuthoritativeInstructionState(
    query: DriverPushInstructionStateQuery,
    expected: ExpectedInstructionIdentity,
    command: SendDriverUrgentInstructionCommand,
    signal?: AbortSignal,
  ): Promise<DriverPushInstructionStateSnapshot | null> {
    let serverSnapshot: DriverPushInstructionStateSnapshot | null = null;
    if (
      this.instructionResolver &&
      typeof this.instructionResolver.resolveCurrentInstructionState ===
        "function"
    ) {
      serverSnapshot =
        await this.instructionResolver.resolveCurrentInstructionState(
          query,
          signal,
        );
      signal?.throwIfAborted();
      if (
        !serverSnapshot ||
        !matchesExpectedInstruction(serverSnapshot.instruction, expected)
      ) {
        return null;
      }
    }

    if (typeof command.resolveLatestInstruction === "function") {
      const commandSnapshot = await command.resolveLatestInstruction(
        query,
        signal,
      );
      signal?.throwIfAborted();
      if (
        !commandSnapshot ||
        !matchesExpectedInstruction(commandSnapshot.instruction, expected)
      ) {
        return null;
      }
      if (!serverSnapshot) {
        return commandSnapshot;
      }
    }

    return serverSnapshot;
  }

  async sendUrgentInstruction(
    command: SendDriverUrgentInstructionCommand,
  ): Promise<DriverPushDeliveryResult> {
    const rawInstructionId = readNonBlankString(
      command?.instruction?.instructionId,
    );
    const driverId = readNonBlankString(command?.driverId);

    if (!this.isEnabled()) {
      const result = emptyDeliveryResult(
        "blocked",
        "configuration_blocked",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const instructionDriverId = readNonBlankString(
      command?.instruction?.driverId,
    );
    if (!driverId || !instructionDriverId) {
      const result = emptyDeliveryResult(
        "rejected",
        "invalid_driver_identity",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    if (instructionDriverId !== driverId) {
      const result = emptyDeliveryResult(
        "rejected",
        "driver_identity_mismatch",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    if (!rawInstructionId) {
      const result = emptyDeliveryResult(
        "rejected",
        "instruction_not_eligible",
        driverId,
        null,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    // Fast-reject non-urgent kinds, disallowed severities, or missing task scope
    // before touching any server authority or network IO.
    const hintKind = URGENT_KIND_MAP[command.instruction.kind];
    if (
      !hintKind ||
      !isAllowedSeverityForUrgentKind(hintKind, command.instruction.severity) ||
      (TASK_SCOPED_URGENT_KINDS.has(hintKind) &&
        !readNonBlankString(command.instruction.taskId) &&
        !readNonBlankString(command.instruction.orderId))
    ) {
      const result = emptyDeliveryResult(
        "rejected",
        "instruction_not_eligible",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    if (!this.hasDeviceAuthority()) {
      const result = emptyDeliveryResult(
        "blocked",
        "device_authority_unavailable",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    if (!this.hasInstructionAuthority(command)) {
      const result = emptyDeliveryResult(
        "blocked",
        "instruction_authority_unavailable",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    if (command.eventId !== undefined && !isSafeIdentifier(command.eventId)) {
      const result = emptyDeliveryResult(
        "rejected",
        "instruction_not_eligible",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const preCheckNowMs = Date.now();
    const commandEffectiveAtMs = parseIsoMs(command.instruction.effectiveAt);
    if (commandEffectiveAtMs === null) {
      const result = emptyDeliveryResult(
        "rejected",
        "instruction_not_eligible",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }
    if (commandEffectiveAtMs > preCheckNowMs) {
      const result = emptyDeliveryResult(
        "rejected",
        "instruction_not_yet_effective",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }
    const commandExpiresAtMs = parseOptionalIsoMs(
      command.instruction.expiresAt,
    );
    if (
      command.instruction.expiresAt !== undefined &&
      command.instruction.expiresAt !== null
    ) {
      if (
        commandExpiresAtMs === null ||
        !Number.isFinite(commandExpiresAtMs) ||
        commandExpiresAtMs <= commandEffectiveAtMs ||
        commandExpiresAtMs <= preCheckNowMs
      ) {
        const result = emptyDeliveryResult(
          "rejected",
          "instruction_expired",
          driverId,
          rawInstructionId,
        );
        this.recordAudit(result, command?.requestId);
        return result;
      }
    } else if (hintKind !== "proof_required") {
      const ttlMs = clampDefaultTtlSeconds(command.defaultTtlSeconds) * 1000;
      if (commandEffectiveAtMs + ttlMs <= preCheckNowMs) {
        const result = emptyDeliveryResult(
          "rejected",
          "instruction_expired",
          driverId,
          rawInstructionId,
        );
        this.recordAudit(result, command?.requestId);
        return result;
      }
    }

    const expectedPlatformCode = readNonBlankString(
      command.instruction.platformCode,
    );
    const expectedTaskId = readNonBlankString(command.instruction.taskId);
    const expectedOrderId = readNonBlankString(command.instruction.orderId);
    const effectiveAtIso = new Date(commandEffectiveAtMs).toISOString();
    const sourceExpiresAtIso =
      commandExpiresAtMs !== null
        ? new Date(commandExpiresAtMs).toISOString()
        : null;

    const query: DriverPushInstructionStateQuery = {
      driverId,
      instructionId: rawInstructionId,
      kind: command.instruction.kind,
      platformCode: expectedPlatformCode,
      taskId: expectedTaskId,
      orderId: expectedOrderId,
      effectiveAt: effectiveAtIso,
      expiresAt: sourceExpiresAtIso,
    };

    const expectedIdentity: ExpectedInstructionIdentity = {
      driverId,
      instructionId: rawInstructionId,
      kind: command.instruction.kind,
      severity: command.instruction.severity,
      platformCode: expectedPlatformCode,
      taskId: expectedTaskId,
      orderId: expectedOrderId,
      effectiveAtMs: commandEffectiveAtMs,
      expiresAtMs: commandExpiresAtMs,
    };

    const initialSnapshot = await this.resolveAuthoritativeInstructionState(
      query,
      expectedIdentity,
      command,
    );
    if (!initialSnapshot?.instruction) {
      const result = emptyDeliveryResult(
        "rejected",
        "instruction_not_eligible",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const initialEventOccurredAtMs = parseOptionalIsoMs(
      initialSnapshot.eventOccurredAt,
    );
    if (
      initialEventOccurredAtMs !== null &&
      !Number.isFinite(initialEventOccurredAtMs)
    ) {
      const result = emptyDeliveryResult(
        "rejected",
        "instruction_not_eligible",
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const evaluation = evaluateUrgentDriverOpsInstruction(
      initialSnapshot.instruction,
      {
        nowMs: Date.now(),
        defaultTtlSeconds: command.defaultTtlSeconds,
        presences: initialSnapshot.presences,
        eventId: command.eventId,
        eventOccurredAt: initialSnapshot.eventOccurredAt,
      },
    );
    if (!evaluation.eligible) {
      const result = emptyDeliveryResult(
        "rejected",
        evaluation.reason,
        driverId,
        rawInstructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    }

    const { message: wireMessage } = evaluation;
    return this.deliverToDevices({
      driverId,
      wireMessage,
      platformCode: query.platformCode,
      initialPresences: initialSnapshot.presences,
      onDeviceInvalidated: command.onDeviceInvalidated,
      requestId: command.requestId,
      recheck: (signal) =>
        this.recheckInstructionBeforeSend(
          query,
          expectedIdentity,
          command,
          wireMessage,
          initialEventOccurredAtMs,
          signal,
        ),
    });
  }

  /**
   * Shared tail of every urgent send: device resolution, binding and token
   * checks, credential-deadline fences, pre-send revalidation and invalid
   * device handling. `recheck` is the caller-specific authoritative state
   * check run again right before each post.
   */
  private async deliverToDevices(params: {
    driverId: string;
    wireMessage: DriverUrgentPushMessage;
    platformCode: string | null;
    initialPresences: readonly PlatformPresenceRecord[] | undefined;
    onDeviceInvalidated:
      | ((event: DriverPushDeviceInvalidationEvent) => Promise<void>)
      | undefined;
    requestId: string | undefined;
    recheck: (signal: AbortSignal) => Promise<UrgentRecheckOutcome>;
  }): Promise<DriverPushDeliveryResult> {
    const {
      driverId,
      wireMessage,
      platformCode,
      initialPresences,
      onDeviceInvalidated,
      requestId,
      recheck,
    } = params;
    const profileService = this.driverProfileService!;
    const targetResolver = this.targetResolver!;

    await profileService.prepareProfileAuthority(driverId);
    // Always query authoritative server target resolver; never accept caller-supplied tokens.
    const candidateTargets =
      (await targetResolver.resolveActiveTargets(driverId)) ?? [];

    const outcomes: DriverPushDeviceOutcome[] = [];
    const invalidatedDevices: DriverPushDeviceInvalidationEvent[] = [];
    const acceptedMessageIds: string[] = [];
    const seenTargets = new Set<string>();
    const eligibleTargets: Array<{
      deviceId: string;
      bindingId: string;
      token: string;
      tokenSha256: string;
    }> = [];

    for (const target of candidateTargets) {
      const targetDriverId = readNonBlankString(target?.driverId);
      const bindingId = readNonBlankString(target?.bindingId) ?? "";
      const deviceId = readNonBlankString(target?.deviceId) ?? "";
      if (targetDriverId !== driverId) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_owner_mismatch",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      if (target.status !== "active") {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_inactive",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      if (!deviceId || !bindingId || !isValidDeviceToken(target.token)) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_token_invalid",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      const tokenSha256 = sha256Hex(target.token);
      if (
        target.tokenSha256 !== undefined &&
        target.tokenSha256 !== tokenSha256
      ) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_token_mismatch",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      if (
        (target.binding !== undefined &&
          !isActiveBindingAuthority(target.binding, bindingId, deviceId)) ||
        !this.hasActiveProfileBinding(driverId, bindingId, deviceId)
      ) {
        outcomes.push({
          deviceId,
          bindingId,
          kind: "device_binding_inactive",
          messageId: null,
          errorCode: null,
        });
        continue;
      }
      const dedupeKey = `${deviceId}:${tokenSha256}`;
      if (seenTargets.has(dedupeKey)) {
        continue;
      }
      seenTargets.add(dedupeKey);
      eligibleTargets.push({
        deviceId,
        bindingId,
        token: target.token,
        tokenSha256,
      });
    }

    let blockedReason: "credential_rejected" | "configuration_blocked" | null =
      null;
    let transient = false;
    let internalError = false;
    let expired = false;
    let ineligibleBeforeSend = false;
    let instructionIneligible = false;
    let maxRetryAfterSeconds = 0;

    for (
      let targetIndex = 0;
      targetIndex < eligibleTargets.length;
      targetIndex += 1
    ) {
      const target = eligibleTargets[targetIndex]!;
      if (!this.isEnabled()) {
        instructionIneligible = true;
        ineligibleBeforeSend = true;
        outcomes.push({
          deviceId: target.deviceId,
          bindingId: target.bindingId,
          kind: "ineligible",
          messageId: null,
          errorCode: null,
        });
        break;
      }
      const preTargetNowMs = Date.now();
      if (Date.parse(wireMessage.data.expires_at) <= preTargetNowMs) {
        expired = true;
        outcomes.push({
          deviceId: target.deviceId,
          bindingId: target.bindingId,
          kind: "expired",
          messageId: null,
          errorCode: null,
        });
        break;
      }
      if (
        targetIndex === 0 &&
        wireMessage.data.kind === "reauth_required" &&
        !hasOnlinePresenceForReauth(
          driverId,
          platformCode,
          initialPresences,
          preTargetNowMs,
        )
      ) {
        instructionIneligible = true;
        ineligibleBeforeSend = true;
        outcomes.push({
          deviceId: target.deviceId,
          bindingId: target.bindingId,
          kind: "ineligible",
          messageId: null,
          errorCode: null,
        });
        break;
      }

      // Subsequent targets re-check instruction validity and device authority
      // before credential IO so revoked devices or invalidated instructions
      // do not trigger avoidable metadata requests.
      if (targetIndex > 0) {
        let preCredentialCheck:
          | { kind: "proceed" }
          | { kind: "expired" }
          | { kind: "instruction_ineligible" }
          | { kind: "target_ineligible" }
          | { kind: "transient"; errorCode: string };
        try {
          preCredentialCheck = await withCloudDeadline(
            DRIVER_PUSH_CLOUD_DEADLINE_MS,
            async (signal) => {
              try {
                const preSendInstructionCheck = await recheck(signal);
                signal.throwIfAborted();
                if (preSendInstructionCheck.status === "expired") {
                  return { kind: "expired" as const };
                }
                if (preSendInstructionCheck.status === "ineligible") {
                  return { kind: "instruction_ineligible" as const };
                }

                if (
                  !this.hasActiveProfileBinding(
                    driverId,
                    target.bindingId,
                    target.deviceId,
                  )
                ) {
                  return { kind: "target_ineligible" as const };
                }

                const preSendTarget =
                  await targetResolver.findTargetForValidation(
                    driverId,
                    target.deviceId,
                    target.bindingId,
                    signal,
                  );
                signal.throwIfAborted();
                if (!this.isEnabled()) {
                  return { kind: "instruction_ineligible" as const };
                }
                if (
                  !this.isValidatedTargetMatch(
                    preSendTarget,
                    driverId,
                    target,
                  ) ||
                  !this.hasActiveProfileBinding(
                    driverId,
                    target.bindingId,
                    target.deviceId,
                  )
                ) {
                  return { kind: "target_ineligible" as const };
                }

                const preSendNowMs = Date.now();
                if (
                  wireMessage.data.kind === "reauth_required" &&
                  !hasOnlinePresenceForReauth(
                    driverId,
                    platformCode,
                    preSendInstructionCheck.snapshot.presences,
                    preSendNowMs,
                  )
                ) {
                  return { kind: "instruction_ineligible" as const };
                }
                if (Date.parse(wireMessage.data.expires_at) <= preSendNowMs) {
                  return { kind: "expired" as const };
                }
                return { kind: "proceed" as const };
              } catch (error) {
                if (signal.aborted) {
                  throw error;
                }
                throw new PreCredentialValidationFailure(error);
              }
            },
          );
        } catch (error) {
          if (error instanceof PreCredentialValidationFailure) {
            throw error.failure;
          }
          preCredentialCheck = {
            kind: "transient",
            errorCode: "TRANSPORT_ERROR",
          };
        }

        if (preCredentialCheck.kind === "expired") {
          expired = true;
          outcomes.push({
            deviceId: target.deviceId,
            bindingId: target.bindingId,
            kind: "expired",
            messageId: null,
            errorCode: null,
          });
          break;
        }
        if (preCredentialCheck.kind === "instruction_ineligible") {
          instructionIneligible = true;
          ineligibleBeforeSend = true;
          outcomes.push({
            deviceId: target.deviceId,
            bindingId: target.bindingId,
            kind: "ineligible",
            messageId: null,
            errorCode: null,
          });
          break;
        }
        if (preCredentialCheck.kind === "target_ineligible") {
          ineligibleBeforeSend = true;
          outcomes.push({
            deviceId: target.deviceId,
            bindingId: target.bindingId,
            kind: "ineligible",
            messageId: null,
            errorCode: null,
          });
          continue;
        }
        if (preCredentialCheck.kind === "transient") {
          transient = true;
          outcomes.push({
            deviceId: target.deviceId,
            bindingId: target.bindingId,
            kind: "transient",
            messageId: null,
            errorCode: preCredentialCheck.errorCode,
          });
          continue;
        }
      }

      let expiredDuringValidation = false;
      let instructionIneligibleDuringValidation = false;
      const result = await this.provider.send(
        wireMessage,
        { deviceId: target.deviceId, token: target.token },
        async (signal) => {
          const instructionCheck = await recheck(signal);
          if (instructionCheck.status === "expired") {
            expiredDuringValidation = true;
            return false;
          }
          if (instructionCheck.status === "ineligible") {
            instructionIneligibleDuringValidation = true;
            return false;
          }

          // Single final authoritative check combining active binding and
          // token ownership; only synchronous guards run after this await.
          const currentTarget = await targetResolver.findTargetForValidation(
            driverId,
            target.deviceId,
            target.bindingId,
            signal,
          );
          signal.throwIfAborted();
          if (!this.isEnabled()) {
            instructionIneligibleDuringValidation = true;
            return false;
          }
          if (!this.isValidatedTargetMatch(currentTarget, driverId, target)) {
            return false;
          }
          if (
            !this.hasActiveProfileBinding(
              driverId,
              target.bindingId,
              target.deviceId,
            )
          ) {
            return false;
          }
          const finalGuardNowMs = Date.now();
          if (
            wireMessage.data.kind === "reauth_required" &&
            !hasOnlinePresenceForReauth(
              driverId,
              platformCode,
              instructionCheck.snapshot.presences,
              finalGuardNowMs,
            )
          ) {
            instructionIneligibleDuringValidation = true;
            return false;
          }
          if (Date.parse(wireMessage.data.expires_at) <= finalGuardNowMs) {
            expiredDuringValidation = true;
            return false;
          }
          return true;
        },
      );

      const normalizedKind: DriverPushProviderResult["kind"] =
        result.kind === "ineligible" && expiredDuringValidation
          ? "expired"
          : result.kind;

      outcomes.push({
        deviceId: target.deviceId,
        bindingId: target.bindingId,
        kind: normalizedKind,
        messageId: result.kind === "accepted" ? result.messageId : null,
        errorCode: "errorCode" in result ? (result.errorCode ?? null) : null,
      });

      if (normalizedKind === "accepted" && result.kind === "accepted") {
        acceptedMessageIds.push(result.messageId);
      } else if (normalizedKind === "invalid" && result.kind === "invalid") {
        const event: DriverPushDeviceInvalidationEvent = {
          driverId,
          bindingId: target.bindingId,
          deviceId: target.deviceId,
          tokenSha256: target.tokenSha256,
          reason: "provider_invalid",
          errorCode: result.errorCode ?? "INVALID_ARGUMENT",
        };
        invalidatedDevices.push(event);
        await onDeviceInvalidated?.(event);
        await targetResolver.invalidateTarget?.(event);
      } else if (
        normalizedKind === "credential_rejected" ||
        normalizedKind === "configuration_blocked"
      ) {
        blockedReason = normalizedKind;
      } else if (
        normalizedKind === "transient" &&
        result.kind === "transient"
      ) {
        transient = true;
        if (result.retryAfterSeconds !== undefined) {
          maxRetryAfterSeconds = Math.max(
            maxRetryAfterSeconds,
            result.retryAfterSeconds,
          );
        }
      } else if (normalizedKind === "internal_error") {
        internalError = true;
      } else if (normalizedKind === "ineligible") {
        ineligibleBeforeSend = true;
        if (instructionIneligibleDuringValidation) {
          instructionIneligible = true;
          break;
        }
      } else if (normalizedKind === "expired") {
        expired = true;
        break;
      }
    }

    const baseFields = {
      instructionId: wireMessage.data.instruction_id,
      eventId: wireMessage.data.event_id,
      resourceType: wireMessage.data.resource_type,
      resourceId: wireMessage.data.resource_id,
      driverId,
      event: wireMessage.data.event,
      acceptedMessageIds,
      outcomes,
      invalidatedDevices,
    };

    let deliveryResult: DriverPushDeliveryResult;
    if (acceptedMessageIds.length > 0) {
      deliveryResult = { status: "accepted", reason: null, ...baseFields };
    } else if (blockedReason) {
      deliveryResult = {
        status: "blocked",
        reason: blockedReason,
        ...baseFields,
      };
    } else if (expired) {
      deliveryResult = {
        status: "rejected",
        reason: "instruction_expired",
        ...baseFields,
      };
    } else if (instructionIneligible) {
      deliveryResult = {
        status: "rejected",
        reason: "ineligible_before_send",
        ...baseFields,
      };
    } else if (transient) {
      deliveryResult = {
        status: "failed",
        reason: "provider_transient_error",
        ...baseFields,
        ...(maxRetryAfterSeconds > 0
          ? { retryAfterSeconds: maxRetryAfterSeconds }
          : {}),
      };
    } else if (internalError) {
      deliveryResult = {
        status: "failed",
        reason: "provider_internal_error",
        ...baseFields,
      };
    } else if (ineligibleBeforeSend) {
      deliveryResult = {
        status: "rejected",
        reason: "ineligible_before_send",
        ...baseFields,
      };
    } else {
      deliveryResult = {
        status: "rejected",
        reason: "no_active_device",
        ...baseFields,
      };
    }

    this.recordAudit(deliveryResult, requestId);
    return deliveryResult;
  }

  /**
   * Sends the T0 `driver.task.offered.v1` push for one committed assignment.
   * Reuses the urgent delivery tail (device authority, binding and token
   * checks, pre-send revalidation, invalid-device handling). The payload holds
   * identifiers and fixed copy only, and never outlives acceptanceDeadline.
   */
  async sendTaskOffer(
    command: SendDriverTaskOfferCommand,
  ): Promise<DriverPushDeliveryResult> {
    const driverId = readNonBlankString(command?.driverId);
    const taskId = readNonBlankString(command?.taskId);
    const orderId = readNonBlankString(command?.orderId);
    const assignmentId = readNonBlankString(command?.assignmentId);
    const instructionId = assignmentId ? `task_offer:${assignmentId}` : null;
    const reject = (
      status: DriverPushDeliveryResult["status"],
      reason: DriverPushDeliveryRejectionReason,
    ) => {
      const result = emptyDeliveryResult(
        status,
        reason,
        driverId,
        instructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    };

    if (!this.isEnabled()) {
      return reject("blocked", "configuration_blocked");
    }
    if (!driverId || !taskId || !orderId || !assignmentId) {
      return reject("rejected", "instruction_not_eligible");
    }
    if (!this.hasDeviceAuthority()) {
      return reject("blocked", "device_authority_unavailable");
    }
    if (typeof command.resolveLatestOffer !== "function") {
      return reject("blocked", "instruction_authority_unavailable");
    }
    const assignedAtMs = parseIsoMs(command.assignedAt);
    const deadlineMs = parseIsoMs(command.acceptanceDeadline);
    if (assignedAtMs === null || deadlineMs === null) {
      return reject("rejected", "instruction_not_eligible");
    }
    const nowMs = Date.now();
    if (deadlineMs <= nowMs) {
      return reject("rejected", "instruction_expired");
    }

    const expected: DriverTaskOfferSnapshot = {
      driverId,
      taskId,
      orderId,
      assignmentId,
      assignedAt: new Date(assignedAtMs).toISOString(),
      acceptanceDeadline: new Date(deadlineMs).toISOString(),
    };
    const matchesExpected = (
      latest: DriverTaskOfferSnapshot | null | undefined,
    ): boolean => {
      if (!latest || typeof latest !== "object") return false;
      return (
        readNonBlankString(latest.driverId) === expected.driverId &&
        readNonBlankString(latest.taskId) === expected.taskId &&
        readNonBlankString(latest.orderId) === expected.orderId &&
        readNonBlankString(latest.assignmentId) === expected.assignmentId &&
        parseIsoMs(latest.assignedAt) === assignedAtMs &&
        parseIsoMs(latest.acceptanceDeadline) === deadlineMs
      );
    };

    const initial = await command.resolveLatestOffer();
    if (!matchesExpected(initial)) {
      return reject("rejected", "instruction_not_eligible");
    }

    const expiresAtMs = Math.min(
      deadlineMs,
      nowMs + MAX_URGENT_INSTRUCTION_TTL_SECONDS * 1000,
    );
    const eventId = `evt:${sha256Hex(
      JSON.stringify([
        taskId,
        assignmentId,
        expected.assignedAt,
        DRIVER_TASK_OFFER_PUSH_EVENT,
      ]),
    ).slice(0, 32)}`;
    const wireMessage: DriverUrgentPushMessage = {
      notification: {
        title: DRIVER_TASK_OFFER_PUSH_NOTIFICATION.title,
        body: DRIVER_TASK_OFFER_PUSH_NOTIFICATION.body,
      },
      data: {
        event_id: eventId,
        resource_type: "driver_task",
        resource_id: toSafeResourceId(taskId),
        instruction_id: instructionId!,
        event: DRIVER_TASK_OFFER_PUSH_EVENT,
        kind: DRIVER_TASK_OFFER_PUSH_KIND,
        severity: "critical",
        effective_at: expected.assignedAt,
        expires_at: new Date(expiresAtMs).toISOString(),
        task_id: taskId,
        order_id: orderId,
      },
    };

    return this.deliverCommittedEvent({
      driverId,
      wireMessage,
      onDeviceInvalidated: command.onDeviceInvalidated,
      requestId: command.requestId,
      deadlineMs,
      isStillCurrent: async (signal) =>
        matchesExpected(await command.resolveLatestOffer(signal)),
    });
  }

  /**
   * Sends the T0 `driver.sos.acknowledged.v1` push for one committed duty
   * acknowledgment. The payload holds the SOS event id and fixed copy only.
   * The expiry counts from the acknowledgment, so a late retry cannot extend it.
   */
  async sendSosAcknowledgement(
    command: SendDriverSosAcknowledgementCommand,
  ): Promise<DriverPushDeliveryResult> {
    const driverId = readNonBlankString(command?.driverId);
    const sosEventId = readNonBlankString(command?.sosEventId);
    const instructionId = sosEventId ? `sos_ack:${sosEventId}` : null;
    const reject = (
      status: DriverPushDeliveryResult["status"],
      reason: DriverPushDeliveryRejectionReason,
    ) => {
      const result = emptyDeliveryResult(
        status,
        reason,
        driverId,
        instructionId,
      );
      this.recordAudit(result, command?.requestId);
      return result;
    };

    if (!this.isEnabled()) {
      return reject("blocked", "configuration_blocked");
    }
    const acknowledgedAtMs = parseIsoMs(command?.acknowledgedAt);
    if (!driverId || !sosEventId || acknowledgedAtMs === null) {
      return reject("rejected", "instruction_not_eligible");
    }
    if (!this.hasDeviceAuthority()) {
      return reject("blocked", "device_authority_unavailable");
    }
    if (typeof command.resolveLatestAcknowledgement !== "function") {
      return reject("blocked", "instruction_authority_unavailable");
    }
    const expiresAtMs =
      acknowledgedAtMs + DEFAULT_URGENT_INSTRUCTION_TTL_SECONDS * 1000;
    if (expiresAtMs <= Date.now()) {
      return reject("rejected", "instruction_expired");
    }

    const isStillCurrent = async (signal?: AbortSignal) => {
      const latest = await command.resolveLatestAcknowledgement(signal);
      return (
        !!latest &&
        readNonBlankString(latest.driverId) === driverId &&
        readNonBlankString(latest.sosEventId) === sosEventId &&
        parseIsoMs(latest.acknowledgedAt) === acknowledgedAtMs
      );
    };
    if (!(await isStillCurrent())) {
      return reject("rejected", "instruction_not_eligible");
    }

    const acknowledgedAt = new Date(acknowledgedAtMs).toISOString();
    const eventId = `evt:${sha256Hex(
      JSON.stringify([sosEventId, acknowledgedAt, DRIVER_SOS_ACK_PUSH_EVENT]),
    ).slice(0, 32)}`;
    return this.deliverCommittedEvent({
      driverId,
      wireMessage: {
        notification: { ...DRIVER_SOS_ACK_PUSH_NOTIFICATION },
        data: {
          event_id: eventId,
          resource_type: DRIVER_SOS_ACK_PUSH_RESOURCE_TYPE,
          resource_id: toSafeResourceId(sosEventId),
          instruction_id: instructionId!,
          event: DRIVER_SOS_ACK_PUSH_EVENT,
          kind: DRIVER_SOS_ACK_PUSH_KIND,
          severity: "critical",
          effective_at: acknowledgedAt,
          expires_at: new Date(expiresAtMs).toISOString(),
        },
      },
      onDeviceInvalidated: undefined,
      requestId: command.requestId,
      deadlineMs: expiresAtMs,
      isStillCurrent,
    });
  }

  /**
   * Delivers an event outside the ops-instruction authority, re-reading its
   * committed state through `isStillCurrent` right before every post.
   */
  private deliverCommittedEvent(params: {
    driverId: string;
    wireMessage: DriverUrgentPushMessage;
    onDeviceInvalidated:
      | ((event: DriverPushDeviceInvalidationEvent) => Promise<void>)
      | undefined;
    requestId: string | undefined;
    deadlineMs: number;
    isStillCurrent: (signal: AbortSignal) => Promise<boolean>;
  }): Promise<DriverPushDeliveryResult> {
    const { wireMessage, deadlineMs, isStillCurrent, ...delivery } = params;
    return this.deliverToDevices({
      ...delivery,
      wireMessage,
      platformCode: null,
      initialPresences: undefined,
      recheck: async (signal) => {
        signal.throwIfAborted();
        if (!this.isEnabled()) return { status: "ineligible" };
        if (Date.parse(wireMessage.data.expires_at) <= Date.now()) {
          return { status: "expired" };
        }
        const current = await isStillCurrent(signal);
        signal.throwIfAborted();
        if (!current) return { status: "ineligible" };
        if (deadlineMs <= Date.now()) return { status: "expired" };
        return { status: "eligible", snapshot: {} };
      },
    });
  }

  private async recheckInstructionBeforeSend(
    query: DriverPushInstructionStateQuery,
    expectedIdentity: ExpectedInstructionIdentity,
    command: SendDriverUrgentInstructionCommand,
    wireMessage: DriverUrgentPushMessage,
    initialEventOccurredAtMs: number | null,
    signal: AbortSignal,
  ): Promise<
    | { status: "eligible"; snapshot: DriverPushInstructionStateSnapshot }
    | { status: "expired" }
    | { status: "ineligible" }
  > {
    signal.throwIfAborted();
    if (!this.isEnabled()) {
      return { status: "ineligible" };
    }
    const wireExpiresAtMs = Date.parse(wireMessage.data.expires_at);
    if (wireExpiresAtMs <= Date.now()) {
      return { status: "expired" };
    }
    const latestSnapshot = await this.resolveAuthoritativeInstructionState(
      query,
      expectedIdentity,
      command,
      signal,
    );
    signal.throwIfAborted();
    if (!latestSnapshot?.instruction) {
      return { status: "ineligible" };
    }
    const latestEventOccurredAtMs = parseOptionalIsoMs(
      latestSnapshot.eventOccurredAt,
    );
    if (initialEventOccurredAtMs === null) {
      if (latestEventOccurredAtMs !== null) {
        return { status: "ineligible" };
      }
    } else if (
      latestEventOccurredAtMs === null ||
      !Number.isFinite(latestEventOccurredAtMs) ||
      latestEventOccurredAtMs !== initialEventOccurredAtMs
    ) {
      return { status: "ineligible" };
    }
    const latestEvaluation = evaluateUrgentDriverOpsInstruction(
      latestSnapshot.instruction,
      {
        nowMs: Date.now(),
        defaultTtlSeconds: command.defaultTtlSeconds,
        presences: latestSnapshot.presences,
        eventId: command.eventId,
        eventOccurredAt: latestSnapshot.eventOccurredAt,
      },
    );
    if (!latestEvaluation.eligible) {
      if (latestEvaluation.reason === "instruction_expired") {
        return { status: "expired" };
      }
      return { status: "ineligible" };
    }
    if (latestEvaluation.expiresAtMs <= Date.now()) {
      return { status: "expired" };
    }
    if (
      latestEvaluation.message.data.event_id !== wireMessage.data.event_id ||
      latestEvaluation.message.data.event !== wireMessage.data.event ||
      latestEvaluation.message.data.severity !== wireMessage.data.severity ||
      latestEvaluation.message.data.effective_at !==
        wireMessage.data.effective_at ||
      latestEvaluation.expiresAtMs < wireExpiresAtMs ||
      latestEvaluation.message.data.resource_type !==
        wireMessage.data.resource_type ||
      latestEvaluation.message.data.resource_id !== wireMessage.data.resource_id
    ) {
      return { status: "ineligible" };
    }
    if (command.revalidateInstruction) {
      const instructionValid = await command.revalidateInstruction(
        latestSnapshot.instruction,
        signal,
      );
      signal.throwIfAborted();
      if (!instructionValid) {
        return { status: "ineligible" };
      }
      if (wireExpiresAtMs <= Date.now()) {
        return { status: "expired" };
      }
    }
    return { status: "eligible", snapshot: latestSnapshot };
  }

  private isValidatedTargetMatch(
    currentTarget: DriverPushValidatedDeviceTarget | null,
    driverId: string,
    target: {
      deviceId: string;
      bindingId: string;
      token: string;
      tokenSha256: string;
    },
  ): boolean {
    return Boolean(
      currentTarget &&
      readNonBlankString(currentTarget.driverId) === driverId &&
      readNonBlankString(currentTarget.bindingId) === target.bindingId &&
      readNonBlankString(currentTarget.deviceId) === target.deviceId &&
      currentTarget.status === "active" &&
      isValidDeviceToken(currentTarget.token) &&
      currentTarget.token === target.token &&
      (currentTarget.tokenSha256 === undefined ||
        currentTarget.tokenSha256 === target.tokenSha256) &&
      isActiveBindingAuthority(
        currentTarget.binding,
        target.bindingId,
        target.deviceId,
      ),
    );
  }

  private hasActiveProfileBinding(
    driverId: string,
    bindingId: string,
    deviceId: string,
  ): boolean {
    if (!this.driverProfileService) {
      return false;
    }
    const profile = this.driverProfileService.findProfileForDriver(driverId);
    if (!profile) {
      return false;
    }
    return profile.deviceBindings.some(
      (binding) =>
        binding.bindingId === bindingId &&
        binding.deviceId === deviceId &&
        binding.status === "active" &&
        binding.revokedAt === null,
    );
  }

  private recordAudit(result: DriverPushDeliveryResult, requestId?: string) {
    if (!this.auditNotificationService) {
      return;
    }
    const auditInput = {
      actorId: result.driverId ?? "system",
      actorType: "system" as const,
      tenantId: null,
      moduleName: "driver-profile",
      actionName: "send_driver_urgent_push",
      resourceType: result.resourceType ?? "driver_ops_instruction",
      resourceId: result.resourceId ?? result.instructionId ?? "unknown",
      newValuesSummary: {
        status: result.status,
        reason: result.reason,
        driverId: result.driverId,
        instructionId: result.instructionId,
        eventId: result.eventId,
        resourceType: result.resourceType,
        resourceId: result.resourceId,
        event: result.event,
        acceptedCount: result.acceptedMessageIds.length,
        invalidatedDeviceCount: result.invalidatedDevices.length,
        outcomes: result.outcomes.map((outcome) => ({
          deviceId: outcome.deviceId,
          bindingId: outcome.bindingId,
          kind: outcome.kind,
          errorCode: outcome.errorCode,
        })),
      },
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    };
    this.auditNotificationService.recordAuditLog(auditInput);
  }
}
