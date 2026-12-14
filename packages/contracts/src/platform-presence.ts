import type { PlatformCode } from "./platform-codes";
import type {
  ActionReceipt,
  DriverMatchingSuppression,
  DriverOpsInstruction,
  ResourceActionDescriptor,
  UiRefreshMetadata,
} from "./ui-runtime";

export type PlatformPresenceStatus = "online" | "offline" | "busy";

export type PlatformEligibility = "eligible" | "ineligible" | "pending";

/** The 7 driver platform binding states from
 * docs/02-architecture/driver-platform-binding-and-offline-contract-20260524.md
 * §4. Backend-derived from the presence record and adapter health; never
 * set directly by the Driver App. */
export type PlatformBindingState =
  | "not_bound"
  | "bound_offline"
  | "bound_online"
  | "reauth_required"
  | "suspended"
  | "incident_hold"
  | "degraded";

export interface PlatformPresenceRecord {
  driverId: string;
  platformCode: PlatformCode;
  accountId: string | null;
  status: PlatformPresenceStatus;
  eligibility: PlatformEligibility;
  tokenExpiresAt: string | null;
  reauthRequired: boolean;
  lastOnlineAt: string | null;
  lastOfflineAt: string | null;
  /** Last liveness ping for this platform binding; used to detect a stale
   * "online"/"busy" status whose app has stopped reporting in. */
  lastHeartbeatAt: string | null;
  updatedAt: string;
  /** Backend-derived; optional so existing producers of this record type do
   * not have to be updated to keep compiling. Always present on records
   * returned from the platform-presence summary and bind/unbind endpoints. */
  bindingState?: PlatformBindingState;
  /** Backend-derived authoritative order-acceptance flag (contract §1/§4).
   * Always false for not_bound, bound_offline, incident_hold, suspended,
   * reauth_required, degraded, busy, or non-eligible records. */
  canReceiveOrders?: boolean;
  /** Safely masked platform account identifier for UI presentation. */
  maskedAccountId?: string | null;
  /** Opaque backend binding instance epoch for optimistic concurrency checks. */
  bindingEpoch?: string | null;
  /** Backend-authoritative platform configuration flag (Q-DRV06). */
  driverSelfServiceBinding?: boolean;
  /** Backend-authoritative per-resource action descriptors (Q-X13 / amendment §3.1). */
  availableActions?: ResourceActionDescriptor[];
  /** Backend action receipt returned by platform-presence mutations. */
  actionReceipt?: ActionReceipt;
}

/** Reason a driver's cross-platform presence blocks a new owned-fleet
 * dispatch: actively busy elsewhere, or disconnected (explicitly offline, or
 * an "online"/"busy" record whose heartbeat has gone stale). */
export type PlatformPresenceDispatchBlockReason =
  | "busy"
  | "offline"
  | "heartbeat_expired";

export interface PlatformPresenceDispatchBlock {
  platformCode: PlatformCode;
  reason: PlatformPresenceDispatchBlockReason;
}

export type PlatformPresenceAdapterStatus =
  | "healthy"
  | "degraded"
  | "down"
  | "unknown";

export interface PlatformPresenceAdapterStatusRecord {
  platformCode: PlatformCode;
  status: PlatformPresenceAdapterStatus;
  blockingReason: string | null;
  lastSyncAt: string | null;
}

export interface DriverPlatformSuppressionSummary {
  incidentHeld: boolean;
  onLeave: boolean;
}

export interface PlatformPresenceSummary {
  driverId: string;
  presences: PlatformPresenceRecord[];
  /** Backend-advertised self-service bindable platforms for Driver App
   * bind/unbind UI. Separated from `presences` so general availability
   * callers (Shift, Onboarding, Home, Ops) never evaluate synthetic or
   * post-unbind `not_bound` rows as pending/ineligible platforms. */
  bindablePlatforms?: PlatformPresenceRecord[];
  /** Backend-authoritative driver-level suppression flags (independent of
   * the 7 per-platform binding states so an unbound driver still preserves
   * incident hold / leave suppression signals). */
  driverSuppression?: DriverPlatformSuppressionSummary;
  /** Backend-authoritative cross-platform owned-fleet dispatch block
   * (e.g. real-platform busy, offline, or heartbeat_expired; excludes
   * forwarder_sandbox). */
  ownedDispatchBlock?: PlatformPresenceDispatchBlock | null;
  adapterStatuses?: PlatformPresenceAdapterStatusRecord[];
  /** Canonical matching suppressions derived from backend authority. */
  matchingSuppressions?: DriverMatchingSuppression[];
  /** Canonical backend-derived instructions for the driver/ops view. */
  opsInstructions?: DriverOpsInstruction[];
  /** Canonical freshness metadata for platform presence snapshots. */
  refresh?: UiRefreshMetadata;
  notes?: string[];
}

export interface SetPlatformOnlineCommand {
  platformCode: PlatformCode;
  tokenExpiresAt?: string | null;
  /** Required for driver self-service mutations to confirm the active bound account. */
  expectedAccountId?: string | null;
  /** Required for driver self-service mutations; pass explicit `null` only for legacy bindings with `bindingEpoch: null`. */
  expectedBindingEpoch?: string | null;
}

export interface SetPlatformOfflineCommand {
  platformCode: PlatformCode;
  /** Required for driver self-service mutations to confirm the active bound account. */
  expectedAccountId?: string | null;
  /** Required for driver self-service mutations; pass explicit `null` only for legacy bindings with `bindingEpoch: null`. */
  expectedBindingEpoch?: string | null;
}

export interface SetPlatformBusyCommand {
  platformCode: PlatformCode;
}

export interface RecordPlatformHeartbeatCommand {
  platformCode: PlatformCode;
}

export interface BindPlatformAccountCommand {
  platformCode: PlatformCode;
  /** Omitted for adapters (e.g. the forwarder sandbox) that assign the
   * account id themselves on confirmation. */
  accountId?: string | null;
}

export interface UnbindPlatformAccountCommand {
  platformCode: PlatformCode;
  /** Required for driver self-service unbind to confirm the active bound account. */
  expectedAccountId?: string | null;
  /** Required for driver self-service unbind; pass explicit `null` only for legacy bindings with `bindingEpoch: null`. */
  expectedBindingEpoch?: string | null;
  /** Required non-empty reason for driver self-service unbind. */
  reason?: string | null;
}
