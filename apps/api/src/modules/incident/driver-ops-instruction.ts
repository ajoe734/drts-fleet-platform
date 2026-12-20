import type {
  AuditLogRecord,
  DriverMatchingSuppression,
  DriverMatchingSuppressionReason,
  DriverOpsInstruction,
  DriverTaskAction,
  DriverTaskRecord,
  PlatformPresenceAdapterStatusRecord,
  PlatformPresenceRecord,
  ResourceActionDescriptor,
  UnifiedDriverTaskView,
} from "@drts/contracts";

/**
 * Maps internal identity actorType values (e.g. `driver_user`) onto the
 * canonical `AuditLogRecord["actorType"]` union without narrowing errors.
 */
export function resolveAuditLogActorType(
  actorType?: string | null,
): AuditLogRecord["actorType"] {
  switch (actorType) {
    case "system":
    case "platform_admin":
    case "tenant_admin":
    case "ops_user":
    case "ops_observer":
    case "partner_api_key":
    case "partner_user":
    case "referral_passenger":
    case "agency_user":
    case "first_party_passenger":
      return actorType;
    default:
      return "system";
  }
}

/**
 * Internal PostgreSQL persistence model for `ops.phase1_driver_matching_suppressions`.
 * Kept separate from the public `DriverMatchingSuppression` contract; all formal
 * reads pass through `mapPersistedSuppressionToPublic`.
 */
export interface PersistedDriverMatchingSuppression {
  sourceKey: string;
  driverId: string;
  active: boolean;
  reasonCode: string;
  expiresAt: string;
  liftedAt: string | null;
  updatedAt: string;
  effectiveStart?: string | null;
  createdAt?: string | null;
  createdByActorId?: string | null;
  auditId?: string | null;
  platformCode?: string | null;
  serviceBucket?: string | null;
  reasonMessage?: string | null;
  rawRecord?: Record<string, unknown> | null;
}

export interface PersistedSuppressionRowInput {
  source_incident_id?: string | null;
  driver_id?: string | null;
  active?: boolean | null;
  reason_code?: string | null;
  expires_at?: Date | string | null;
  lifted_at?: Date | string | null;
  updated_at?: Date | string | null;
  record?: unknown;
}

// Keep runtime-free of `@drts/contracts` so lightweight CommonJS loaders
// (e.g. `createUiModuleLoader` in clean CI where `@drts/contracts/dist` is
// not prebuilt) can transpile `incident.repository.ts` transitively while
// TypeScript still enforces exact exhaustiveness against the contract type.
const KNOWN_PUBLIC_SUPPRESSION_REASON_MAP: Record<
  DriverMatchingSuppressionReason,
  true
> = {
  shift_offline: true,
  platform_offline: true,
  platform_reauth_required: true,
  driver_cert_invalid: true,
  vehicle_ineligible: true,
  incident_hold: true,
  manual_ops_hold: true,
  external_platform_suspension: true,
  compliance_hold: true,
};

const KNOWN_PUBLIC_SUPPRESSION_REASONS = new Set<string>(
  Object.keys(KNOWN_PUBLIC_SUPPRESSION_REASON_MAP),
);

function toIsoStringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? trimmed : new Date(ms).toISOString();
  }
  return null;
}

function readNonBlankString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

export interface MatchingSuppressionScopeTarget {
  platformCode?: string | null;
  serviceBucket?: string | null;
  failClosedOnUnknownScope?: boolean;
}

function normalizeSuppressionScopeValue(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

/**
 * Evaluates whether a suppression's `(platformCode, serviceBucket)` scope
 * applies to a dispatch/action target. Unscoped (`null`) dimensions apply
 * globally (e.g., `incident_hold` / `DRIVER_ON_LEAVE`). Scoped dimensions
 * apply only when the target matches that exact platform or serviceBucket
 * (or when `failClosedOnUnknownScope` is set and the target dimension is unknown).
 */
export function doesMatchingSuppressionApply(
  suppression: {
    platformCode?: string | null;
    serviceBucket?: string | null;
  },
  target?: MatchingSuppressionScopeTarget,
): boolean {
  const failClosedOnUnknown = target?.failClosedOnUnknownScope === true;
  const suppressionPlatform = normalizeSuppressionScopeValue(
    suppression.platformCode,
  );
  const targetPlatform = normalizeSuppressionScopeValue(target?.platformCode);
  if (suppressionPlatform !== null) {
    if (targetPlatform === null) {
      if (!failClosedOnUnknown) {
        return false;
      }
    } else if (targetPlatform !== suppressionPlatform) {
      return false;
    }
  }

  const suppressionBucket = normalizeSuppressionScopeValue(
    suppression.serviceBucket,
  );
  const targetBucket = normalizeSuppressionScopeValue(target?.serviceBucket);
  if (suppressionBucket !== null) {
    if (targetBucket === null) {
      if (!failClosedOnUnknown) {
        return false;
      }
    } else if (targetBucket !== suppressionBucket) {
      return false;
    }
  }

  return true;
}

export function hasApplicableActiveMatchingSuppression(
  suppressions: readonly DriverMatchingSuppression[],
  target?: MatchingSuppressionScopeTarget,
  nowMs: number = Date.now(),
): boolean {
  return suppressions.some((item) => {
    if (item.status !== "active") {
      return false;
    }
    if (item.expiresAt) {
      const expiresMs = Date.parse(item.expiresAt);
      if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) {
        return false;
      }
    }
    return doesMatchingSuppressionApply(item, target);
  });
}

export function isPersistedSuppressionNotYetEffective(
  row: Pick<
    PersistedDriverMatchingSuppression,
    "active" | "liftedAt" | "effectiveStart"
  >,
  atMs: number = Date.now(),
): boolean {
  if (!row.active || row.liftedAt !== null || !row.effectiveStart) {
    return false;
  }
  const startMs = Date.parse(row.effectiveStart);
  if (Number.isNaN(startMs)) {
    return false;
  }
  return atMs < startMs;
}

export function isPersistedSuppressionActive(
  row: Pick<
    PersistedDriverMatchingSuppression,
    "active" | "liftedAt" | "expiresAt" | "effectiveStart"
  >,
  atMs: number = Date.now(),
): boolean {
  if (!row.active || row.liftedAt !== null) {
    return false;
  }
  if (isPersistedSuppressionNotYetEffective(row, atMs)) {
    return false;
  }
  const expiresMs = Date.parse(row.expiresAt);
  if (Number.isNaN(expiresMs)) {
    return false;
  }
  return expiresMs > atMs;
}

export function toPersistedSuppressionJsonb(
  row: PersistedDriverMatchingSuppression,
): Record<string, unknown> {
  const base: Record<string, unknown> = row.rawRecord
    ? { ...row.rawRecord }
    : {};
  return {
    ...base,
    sourceKey: row.sourceKey,
    sourceIncidentId:
      readNonBlankString(base.sourceIncidentId) ?? row.sourceKey,
    driverId: row.driverId,
    active: row.active,
    reasonCode: row.reasonCode,
    expiresAt: row.expiresAt,
    liftedAt: row.liftedAt,
    updatedAt: row.updatedAt,
    ...(row.effectiveStart ? { effectiveStart: row.effectiveStart } : {}),
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    ...(row.createdByActorId !== undefined
      ? { createdByActorId: row.createdByActorId }
      : {}),
    ...(row.auditId !== undefined ? { auditId: row.auditId } : {}),
    ...(row.platformCode !== undefined
      ? { platformCode: row.platformCode }
      : {}),
    ...(row.serviceBucket !== undefined
      ? { serviceBucket: row.serviceBucket }
      : {}),
    ...(row.reasonMessage ? { reasonMessage: row.reasonMessage } : {}),
  };
}

/**
 * Single parser for `ops.phase1_driver_matching_suppressions` rows and
 * legacy in-memory/test JSONB payloads. Never invents nonexistent sources.
 */
export function parsePersistedSuppressionRow(
  input: PersistedSuppressionRowInput,
): PersistedDriverMatchingSuppression | null {
  const raw = parseJsonRecord(input.record);
  const driverId =
    readNonBlankString(input.driver_id) ?? readNonBlankString(raw?.driverId);
  if (!driverId) {
    return null;
  }

  const leaveId = readNonBlankString(raw?.leaveId);
  const sourceIncidentId = readNonBlankString(raw?.sourceIncidentId);
  const rawSourceKey = readNonBlankString(raw?.sourceKey);
  const suppressionIdFromPublic = readNonBlankString(raw?.suppressionId);
  const derivedFromSuppressionId = suppressionIdFromPublic
    ? suppressionIdFromPublic.replace(
        /^(incident|leave|compliance|ops|suppression):/,
        "",
      )
    : null;
  const sourceKey =
    readNonBlankString(input.source_incident_id) ??
    sourceIncidentId ??
    leaveId ??
    rawSourceKey ??
    derivedFromSuppressionId ??
    "unknown";

  const reasonCode =
    readNonBlankString(input.reason_code) ??
    readNonBlankString(raw?.reasonCode) ??
    readNonBlankString(raw?.reason) ??
    (leaveId ? "DRIVER_ON_LEAVE" : "incident");

  const expiresAt =
    toIsoStringOrNull(input.expires_at) ??
    toIsoStringOrNull(raw?.expiresAt) ??
    toIsoStringOrNull(raw?.effectiveEnd) ??
    toIsoStringOrNull(raw?.releasedAt);
  if (!expiresAt) {
    return null;
  }

  const liftedAt =
    input.lifted_at !== undefined
      ? toIsoStringOrNull(input.lifted_at)
      : raw?.liftedAt !== undefined
        ? toIsoStringOrNull(raw.liftedAt)
        : raw?.releasedAt !== undefined && raw.status === "released"
          ? toIsoStringOrNull(raw.releasedAt)
          : null;

  const active =
    typeof input.active === "boolean"
      ? input.active
      : typeof raw?.active === "boolean"
        ? raw.active
        : raw?.status === "released"
          ? false
          : true;

  const effectiveStart =
    toIsoStringOrNull(raw?.effectiveStart) ?? toIsoStringOrNull(raw?.startsAt);

  const updatedAt =
    toIsoStringOrNull(input.updated_at) ??
    toIsoStringOrNull(raw?.updatedAt) ??
    toIsoStringOrNull(raw?.createdAt) ??
    effectiveStart ??
    liftedAt ??
    expiresAt;

  const createdAt =
    toIsoStringOrNull(raw?.createdAt) ?? effectiveStart ?? updatedAt;

  return {
    sourceKey,
    driverId,
    active,
    reasonCode,
    expiresAt,
    liftedAt,
    updatedAt,
    ...(effectiveStart ? { effectiveStart } : {}),
    createdAt,
    createdByActorId: readNonBlankString(raw?.createdByActorId),
    auditId: readNonBlankString(raw?.auditId),
    platformCode: readNonBlankString(raw?.platformCode),
    serviceBucket: readNonBlankString(raw?.serviceBucket),
    reasonMessage: readNonBlankString(raw?.reasonMessage),
    rawRecord: raw,
  };
}

function mapReasonCodeToPublic(reasonCode: string): {
  reason: DriverMatchingSuppressionReason;
  prefix: string;
  defaultMessage: string;
} {
  const normalized = reasonCode.trim();
  if (normalized === "DRIVER_ON_LEAVE" || normalized === "shift_offline") {
    return {
      reason: "shift_offline",
      prefix: "leave",
      defaultMessage:
        "Driver matching is paused while approved leave is active.",
    };
  }
  if (normalized === "incident" || normalized === "incident_hold") {
    return {
      reason: "incident_hold",
      prefix: "incident",
      defaultMessage:
        "Driver matching is suspended due to an active operational incident.",
    };
  }
  if (normalized === "compliance_hold") {
    return {
      reason: "compliance_hold",
      prefix: "compliance",
      defaultMessage:
        "Driver matching is suspended pending compliance verification.",
    };
  }
  if (normalized === "manual_ops_hold") {
    return {
      reason: "manual_ops_hold",
      prefix: "ops",
      defaultMessage: "Driver matching is held by operations control.",
    };
  }
  if (KNOWN_PUBLIC_SUPPRESSION_REASONS.has(normalized)) {
    return {
      reason: normalized as DriverMatchingSuppressionReason,
      prefix: "suppression",
      defaultMessage: `Driver matching is suppressed (${normalized}).`,
    };
  }
  return {
    reason: "manual_ops_hold",
    prefix: "ops",
    defaultMessage: `Driver matching is held (${normalized}).`,
  };
}

/**
 * Unique public read mapping from persisted storage rows to the binding-contract
 * `DriverMatchingSuppression`. Preserves audit/source traceability without
 * inventing fake incidents or actors, and never grants release actions to drivers.
 */
export function mapPersistedSuppressionToPublic(
  row: PersistedDriverMatchingSuppression,
  options?: {
    nowMs?: number;
    audience?: "driver" | "ops";
    canExtend?: boolean;
  },
): DriverMatchingSuppression {
  const nowMs = options?.nowMs ?? Date.now();
  const isActive = isPersistedSuppressionActive(row, nowMs);
  const { reason, prefix, defaultMessage } = mapReasonCodeToPublic(
    row.reasonCode,
  );
  const suppressionId = `${prefix}:${row.sourceKey}`;
  const status: DriverMatchingSuppression["status"] = isActive
    ? "active"
    : "released";
  const releasedAt =
    status === "released" ? (row.liftedAt ?? row.expiresAt) : null;
  const createdAt = row.createdAt ?? row.updatedAt;

  const isIncidentLinked =
    reason === "incident_hold" && !row.sourceKey.startsWith("leave");
  const releaseAction: ResourceActionDescriptor | null =
    options?.audience === "ops" && isActive && isIncidentLinked
      ? {
          action: "extend_matching_suppression",
          enabled: Boolean(options.canExtend),
          requiresReason: true,
          riskLevel: "high",
          ...(options.canExtend
            ? {}
            : { disabledReasonCode: "ops_manager_required" }),
        }
      : null;

  return {
    suppressionId,
    driverId: row.driverId,
    platformCode: row.platformCode ?? null,
    ...(row.serviceBucket !== undefined
      ? { serviceBucket: row.serviceBucket }
      : {}),
    reason,
    reasonMessage: row.reasonMessage?.trim() || defaultMessage,
    status,
    createdAt,
    releasedAt,
    createdByActorId: row.createdByActorId ?? null,
    expiresAt: row.expiresAt,
    releaseAction,
    auditId: row.auditId ?? null,
  };
}

export function hasDriverWriteScope(
  identity: { scopes?: readonly string[] } | null | undefined,
): boolean {
  if (!identity) {
    return true;
  }
  const scopes = Array.isArray(identity.scopes) ? identity.scopes : [];
  if (scopes.length === 0) {
    return true;
  }
  return (
    scopes.includes("driver:write") ||
    scopes.includes("driver:*") ||
    scopes.includes("*")
  );
}

export interface DeriveDriverOpsInstructionsInput {
  driverId: string;
  suppressions?: readonly DriverMatchingSuppression[];
  presences?: readonly PlatformPresenceRecord[];
  adapterStatuses?: readonly PlatformPresenceAdapterStatusRecord[];
  tasks?: readonly UnifiedDriverTaskView[];
  ownedTasks?: readonly DriverTaskRecord[];
  audience?: "driver" | "ops";
  isDriverWriter?: boolean;
  nowIso?: string;
}

function applyDriverWriteScopeToDescriptor(
  descriptor: ResourceActionDescriptor,
  isDriverWriter: boolean,
): ResourceActionDescriptor {
  if (isDriverWriter || !descriptor.enabled) {
    return descriptor;
  }
  return {
    ...descriptor,
    enabled: false,
    disabledReasonCode:
      descriptor.disabledReasonCode ?? "DRIVER_WRITE_FORBIDDEN",
  };
}

function resolveProofRequiredCompleteActionsFromView(
  task: UnifiedDriverTaskView,
  isDriverWriter: boolean,
): ResourceActionDescriptor[] {
  if (task.orderDomain !== "owned") {
    return [];
  }
  if (Array.isArray(task.availableActions)) {
    const completeDescriptor = task.availableActions.find(
      (descriptor) => descriptor.action === "complete",
    );
    return completeDescriptor
      ? [applyDriverWriteScopeToDescriptor(completeDescriptor, isDriverWriter)]
      : [];
  }
  if (!task.allowedActions.includes("complete")) {
    return [];
  }
  return buildTaskAvailableActions(task, { isDriverWriter }).filter(
    (descriptor) => descriptor.action === "complete",
  );
}

function resolveProofRequiredCompleteActionsFromOwnedTask(
  owned: DriverTaskRecord,
  isDriverWriter: boolean,
): ResourceActionDescriptor[] {
  if (owned.sourcePlatform != null) {
    return [];
  }
  if (Array.isArray(owned.availableActions)) {
    const completeDescriptor = owned.availableActions.find(
      (descriptor) => descriptor.action === "complete",
    );
    return completeDescriptor
      ? [applyDriverWriteScopeToDescriptor(completeDescriptor, isDriverWriter)]
      : [];
  }
  return buildOwnedTaskRecordAvailableActions(owned, {
    isDriverWriter,
  }).filter((descriptor) => descriptor.action === "complete");
}

/**
 * Derives deterministic, traceable `DriverOpsInstruction[]` from persisted
 * suppressions, platform binding/adapter state, and driver tasks.
 * Strictly isolates records to `input.driverId` and never invents driver
 * permissions to lift suppressions or perform unauthorized forwarded actions.
 */
export function deriveDriverOpsInstructions(
  input: DeriveDriverOpsInstructionsInput,
): DriverOpsInstruction[] {
  const driverId = input.driverId.trim();
  if (!driverId) return [];

  const nowIso = input.nowIso ?? new Date().toISOString();
  const byId = new Map<string, DriverOpsInstruction>();
  const adapterByCode = new Map(
    (input.adapterStatuses ?? []).map((entry) => [entry.platformCode, entry]),
  );

  for (const suppression of input.suppressions ?? []) {
    if (suppression.driverId !== driverId || suppression.status !== "active") {
      continue;
    }
    const isIncidentHold = suppression.reason === "incident_hold";
    const instructionId = `inst:suppression:${suppression.suppressionId}`;
    const availableActions =
      input.audience === "ops" && suppression.releaseAction
        ? [suppression.releaseAction]
        : [];
    byId.set(instructionId, {
      instructionId,
      kind: isIncidentHold ? "incident_hold" : "matching_suppressed",
      severity: isIncidentHold ? "critical" : "warning",
      title: isIncidentHold
        ? "Incident matching hold active"
        : "Dispatch matching suppressed",
      message: suppression.reasonMessage,
      driverId,
      platformCode: suppression.platformCode,
      effectiveAt: suppression.createdAt,
      expiresAt: suppression.expiresAt ?? null,
      availableActions,
    });
  }

  for (const presence of input.presences ?? []) {
    if (presence.driverId !== driverId) {
      continue;
    }
    if (!presence.accountId?.trim() && presence.bindingState === "not_bound") {
      continue;
    }
    if (
      presence.bindingState === "reauth_required" ||
      presence.reauthRequired
    ) {
      const instructionId = `inst:platform:${driverId}:${presence.platformCode}:reauth_required`;
      byId.set(instructionId, {
        instructionId,
        kind: "reauth_required",
        severity: "warning",
        title: `Re-authentication required (${presence.platformCode})`,
        message: `Platform ${presence.platformCode} requires re-authentication before accepting orders.`,
        driverId,
        platformCode: presence.platformCode,
        effectiveAt: presence.updatedAt || nowIso,
        availableActions: (presence.availableActions ?? []).filter(
          (action) =>
            action.action === "reauth" ||
            action.action === "go_offline" ||
            action.action === "unbind",
        ),
      });
    }

    const adapter = adapterByCode.get(presence.platformCode);
    const adapterUnhealthy =
      adapter?.status === "degraded" ||
      adapter?.status === "down" ||
      presence.bindingState === "degraded";
    if (adapterUnhealthy && presence.status !== "offline") {
      const instructionId = `inst:platform:${driverId}:${presence.platformCode}:go_offline_required`;
      byId.set(instructionId, {
        instructionId,
        kind: "go_offline_required",
        severity: "warning",
        title: `Go offline on ${presence.platformCode}`,
        message:
          adapter?.blockingReason?.trim() ||
          `Platform adapter for ${presence.platformCode} is degraded; switch offline until service recovers.`,
        driverId,
        platformCode: presence.platformCode,
        effectiveAt: adapter?.lastSyncAt ?? presence.updatedAt ?? nowIso,
        availableActions: (presence.availableActions ?? []).filter(
          (action) => action.action === "go_offline",
        ),
      });
    }
  }

  for (const task of input.tasks ?? []) {
    const platformCode =
      task.sourcePlatform === "drts" ? null : task.sourcePlatform;
    if (task.requiresReauth) {
      const instructionId = `inst:task:${task.taskId}:reauth_required`;
      const reauthPlatform = platformCode ?? task.sourcePlatform;
      byId.set(instructionId, {
        instructionId,
        kind: "reauth_required",
        severity: "warning",
        title: `Re-authentication required (${reauthPlatform})`,
        message:
          task.blockingReason?.trim() ||
          `Platform ${reauthPlatform} requires re-authentication before accepting orders.`,
        driverId,
        platformCode,
        taskId: task.taskId,
        orderId: task.orderId,
        effectiveAt: task.updatedAt || nowIso,
        availableActions: [],
      });
    }

    if (task.requiresManualFallback) {
      const instructionId = `inst:task:${task.taskId}:manual_fallback_pending`;
      byId.set(instructionId, {
        instructionId,
        kind: "manual_fallback_pending",
        severity: "warning",
        title: "Manual dispatch coordination pending",
        message:
          task.syncIssueSummary?.trim() ||
          task.blockingReason?.trim() ||
          "External order requires manual operations coordination; follow ops instructions.",
        driverId,
        platformCode,
        taskId: task.taskId,
        orderId: task.orderId,
        effectiveAt: task.updatedAt || nowIso,
        availableActions: [],
      });
    }

    if (task.localStatus === "sync_failed") {
      const instructionId = `inst:task:${task.taskId}:sync_failed`;
      byId.set(instructionId, {
        instructionId,
        kind: "sync_failed",
        severity: "warning",
        title: "Platform sync failed",
        message:
          task.syncIssueSummary?.trim() ||
          task.blockingReason?.trim() ||
          "Platform status synchronization failed; awaiting backend reconciliation.",
        driverId,
        platformCode,
        taskId: task.taskId,
        orderId: task.orderId,
        effectiveAt: task.updatedAt || nowIso,
        availableActions: [],
      });
    } else if (task.localStatus === "lost_race") {
      const instructionId = `inst:task:${task.taskId}:lost_race`;
      byId.set(instructionId, {
        instructionId,
        kind: "lost_race",
        severity: "info",
        title: "Offer assigned to another driver",
        message:
          task.blockingReason?.trim() ||
          "External platform assigned this order to another driver.",
        driverId,
        platformCode,
        taskId: task.taskId,
        orderId: task.orderId,
        effectiveAt: task.updatedAt || nowIso,
        availableActions: [],
      });
    } else if (task.localStatus === "cancelled_by_platform") {
      const instructionId = `inst:task:${task.taskId}:cancelled_by_platform`;
      byId.set(instructionId, {
        instructionId,
        kind: "cancelled_by_platform",
        severity: "warning",
        title: "Cancelled by external platform",
        message:
          task.blockingReason?.trim() ||
          "The external platform cancelled this order.",
        driverId,
        platformCode,
        taskId: task.taskId,
        orderId: task.orderId,
        effectiveAt: task.updatedAt || nowIso,
        availableActions: [],
      });
    }

    if (task.localStatus === "proof_pending") {
      const instructionId = `inst:task:${task.taskId}:proof_required`;
      const isDriverWriter = input.isDriverWriter ?? true;
      byId.set(instructionId, {
        instructionId,
        kind: "proof_required",
        severity: "warning",
        title: "Completion proof required",
        message:
          "Upload the required completion proof before finalizing this trip.",
        driverId,
        platformCode,
        taskId: task.taskId,
        orderId: task.orderId,
        effectiveAt: task.updatedAt || nowIso,
        availableActions: resolveProofRequiredCompleteActionsFromView(
          task,
          isDriverWriter,
        ),
      });
    }
  }

  for (const owned of input.ownedTasks ?? []) {
    if (owned.driverId !== driverId) {
      continue;
    }
    if (owned.status === "proof_pending") {
      const instructionId = `inst:task:${owned.taskId}:proof_required`;
      if (!byId.has(instructionId)) {
        const isDriverWriter = input.isDriverWriter ?? true;
        byId.set(instructionId, {
          instructionId,
          kind: "proof_required",
          severity: "warning",
          title: "Completion proof required",
          message:
            "Upload the required completion proof before finalizing this trip.",
          driverId,
          platformCode: owned.sourcePlatform,
          taskId: owned.taskId,
          orderId: owned.orderId,
          effectiveAt: owned.startedAt ?? owned.acceptedAt ?? nowIso,
          availableActions: resolveProofRequiredCompleteActionsFromOwnedTask(
            owned,
            isDriverWriter,
          ),
        });
      }
    }
  }

  return Array.from(byId.values());
}

const OWNED_TASK_ACTION_RISK: Record<
  DriverTaskAction,
  ResourceActionDescriptor["riskLevel"]
> = {
  accept: "low",
  reject: "medium",
  depart: "low",
  arrived_pickup: "low",
  start: "low",
  complete: "medium",
};

const FORWARDED_ALLOWED_ACTIONS = new Set<DriverTaskAction>([
  "accept",
  "reject",
]);

/**
 * Builds backend-authoritative `ResourceActionDescriptor[]` for a task view.
 * Forwarded tasks NEVER receive owned lifecycle actions (`depart`, `arrived_pickup`,
 * `start`, `complete`) and NEVER receive enabled `accept`/`reject` outside
 * active `broadcasted` offers without blocking issues.
 */
export function buildTaskAvailableActions(
  task: Pick<
    UnifiedDriverTaskView,
    | "orderDomain"
    | "localStatus"
    | "allowedActions"
    | "requiresManualFallback"
    | "requiresReauth"
    | "blockingReason"
  >,
  options?: {
    isSuppressed?: boolean;
    isDriverWriter?: boolean;
    platformCannotReceiveOrders?: boolean;
    platformBlockedReasonCode?: string;
  },
): ResourceActionDescriptor[] {
  const isDriverWriter = options?.isDriverWriter ?? true;
  const isSuppressed = Boolean(options?.isSuppressed);
  const platformCannotReceiveOrders = Boolean(
    options?.platformCannotReceiveOrders,
  );

  if (task.orderDomain === "forwarded") {
    if (task.localStatus !== "broadcasted") {
      return [];
    }
    const descriptors: ResourceActionDescriptor[] = [];
    for (const action of task.allowedActions) {
      if (!FORWARDED_ALLOWED_ACTIONS.has(action)) {
        continue;
      }
      let enabled = isDriverWriter;
      let disabledReasonCode: string | undefined = isDriverWriter
        ? undefined
        : "DRIVER_WRITE_FORBIDDEN";

      if (enabled && action === "accept" && isSuppressed) {
        enabled = false;
        disabledReasonCode = "MATCHING_SUPPRESSED";
      } else if (enabled && task.requiresReauth) {
        enabled = false;
        disabledReasonCode = "PLATFORM_REAUTH_REQUIRED";
      } else if (
        enabled &&
        action === "accept" &&
        platformCannotReceiveOrders
      ) {
        enabled = false;
        disabledReasonCode =
          options?.platformBlockedReasonCode ??
          "PLATFORM_CANNOT_RECEIVE_ORDERS";
      } else if (enabled && task.requiresManualFallback) {
        enabled = false;
        disabledReasonCode = "MANUAL_FALLBACK_PENDING";
      } else if (enabled && task.blockingReason?.trim()) {
        enabled = false;
        disabledReasonCode = "FORWARDED_ACTION_BLOCKED";
      }

      descriptors.push({
        action,
        enabled,
        riskLevel: action === "reject" ? "medium" : "low",
        ...(action === "reject" ? { requiresReason: false } : {}),
        ...(disabledReasonCode ? { disabledReasonCode } : {}),
      });
    }
    return descriptors;
  }

  return task.allowedActions.map((action) => {
    const blockedBySuppression = action === "accept" && isSuppressed;
    const enabled = isDriverWriter && !blockedBySuppression;
    const disabledReasonCode = !isDriverWriter
      ? "DRIVER_WRITE_FORBIDDEN"
      : blockedBySuppression
        ? "MATCHING_SUPPRESSED"
        : undefined;
    return {
      action,
      enabled,
      riskLevel: OWNED_TASK_ACTION_RISK[action],
      ...(action === "reject" ? { requiresReason: true } : {}),
      ...(disabledReasonCode ? { disabledReasonCode } : {}),
    };
  });
}

export function buildOwnedTaskRecordAvailableActions(
  task: Pick<DriverTaskRecord, "status" | "sourcePlatform">,
  options?: {
    isSuppressed?: boolean;
    isDriverWriter?: boolean;
  },
): ResourceActionDescriptor[] {
  if (task.sourcePlatform != null) {
    // Forwarded mirror tasks never expose owned lifecycle actions directly.
    return [];
  }
  const allowedByStatus: Record<
    DriverTaskRecord["status"],
    DriverTaskAction[]
  > = {
    pending_acceptance: ["accept", "reject"],
    accepted: ["depart"],
    enroute_pickup: ["arrived_pickup"],
    arrived_pickup: ["start"],
    on_trip: ["complete"],
    proof_pending: ["complete"],
    completed: [],
    rejected: [],
    cancelled: [],
  };
  return buildTaskAvailableActions(
    {
      orderDomain: "owned",
      localStatus: task.status,
      allowedActions: allowedByStatus[task.status] ?? [],
      requiresManualFallback: false,
      requiresReauth: false,
      blockingReason: null,
    },
    options,
  );
}
