/**
 * UI runtime contracts — 12 cross-cutting envelopes / records called out in
 * `docs/05-ui/system-design-answers-all-apps-20260524.md` §7.
 *
 * These types define the SHAPE of UI runtime envelopes that frontends consume
 * from backend read models, plus a few domain-specific records that newly
 * emerged from the system design pass. They have NO runtime behavior — only
 * type definitions.
 *
 * Cross-cutting envelopes (§1):
 *   - UiHealthEnvelope            (Q-X12)
 *   - UiRefreshMetadata           (Q-X01)
 *   - ResourceActionDescriptor    (Q-X13)
 *   - EmptyStateEnvelope          (Q-X15)
 *   - ActionReceipt               (Q-X09 / Q-X10)
 *   - UserNotificationRecord      (Q-X05 / Q-X06)
 *   - CrossAppResourceLink        (Q-X03)
 *   - SearchResultRecord          (Q-X07 / Q-X08)
 *
 * Domain-specific records (§§ 2, 4, 5):
 *   - DriverOpsInstruction              (Q-DRV04)
 *   - DriverMatchingSuppression         (Q-OPS09)
 *   - TenantIntegrationReadinessSummary (Q-TEN10)
 *   - TenantRolloutStateMachineRecord   (Q-ADM05)
 *
 * These do NOT alter existing record types (e.g. `OwnedOrderRecord`,
 * `ComplaintCaseRecord`, `IncidentRecord`, tenant booking records).
 * Field additions to those — `availableActions`, `editableUntil`,
 * `slaStatus`, etc. — land per app in the same PR that rebuilds the
 * consuming UI, so the contract change and its sole consumer move together.
 */

import type { ApiPageInfo, TenantInvoiceRecord } from "./index";

// ─────────────────────────────────────────────────────────────────────────────
// Shared primitives
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Realm of the actor / receiver. Mirrors `IdentityContext['realm']` but does
 * not include `system` for user-facing notifications.
 */
export type UiActorRealm = "platform" | "ops" | "tenant" | "driver";

/**
 * Severity tone used by notifications and degraded banners. Maps to
 * design-token tone scales (`info` / `warning` / `critical`).
 */
export type UiSeverity = "info" | "warning" | "critical";

// ─────────────────────────────────────────────────────────────────────────────
// Q-X12 — UiHealthEnvelope
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-service degradation entry inside `UiHealthEnvelope`.
 */
export interface UiHealthDegradedService {
  service: string;
  impact: string;
  severity: "warning" | "critical";
}

/**
 * Backend-emitted health envelope every page consumes. Replaces the
 * per-page `try/catch -> []` fallback pattern: explicit `degraded` or
 * `down` status with itemized impacted services + last-checked time so
 * the chrome can render an honest banner instead of silently empty data.
 *
 * Consumed by: all 4 app shells (sidebar footer per packets §3.3,
 * page-level degraded banner per packets §3.3).
 */
export interface UiHealthEnvelope {
  status: "healthy" | "degraded" | "down";
  degradedServices: UiHealthDegradedService[];
  lastCheckedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-X01 — UiRefreshMetadata
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-response freshness envelope. Every list/detail API response should
 * carry one so the UI can render a stale indicator and offer a refresh
 * affordance without inventing its own staleness heuristic.
 *
 * Tier is enforced by `RefreshTier` (Q-X02 fixed cadence tiers); the
 * envelope itself does not name the tier, only the absolute freshness of
 * the snapshot it accompanies.
 */
export interface UiRefreshMetadata {
  generatedAt: string;
  staleAfterMs: number;
  dataFreshness: "fresh" | "stale" | "degraded" | "unknown";
  source: "live" | "cache" | "sandbox" | "static";
  lastSuccessfulRefreshAt?: string | null;
  nextSuggestedRefreshAt?: string | null;
  refreshReason?: string | null;
}

/**
 * Per-Q-X02 fixed cadence tiers. UI uses this enum to pick the polling
 * cadence from shared config — pages do not write magic numbers.
 *
 * Tier → cadence:
 *   - urgent       push immediately + poll 5s fallback
 *   - fast         3s
 *   - dispatch     5s
 *   - medium       15s
 *   - medium_slow  30s
 *   - slow         30s
 *   - manual       no polling
 */
export type RefreshTier =
  | "urgent"
  | "fast"
  | "dispatch"
  | "medium"
  | "medium_slow"
  | "slow"
  | "manual";

// ─────────────────────────────────────────────────────────────────────────────
// Q-X13 — ResourceActionDescriptor
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Risk classification for an action. Drives the confirmation pattern per
 * Q-X09:
 *   - low      direct action + toast receipt
 *   - medium   modal confirm + toast receipt
 *   - high     modal confirm + required reason + toast receipt
 */
export type ActionRiskLevel = "low" | "medium" | "high";

/**
 * Single entry in a resource's `availableActions[]`. Backend returns
 * these per resource so the UI can render CTAs without hard-coding
 * role-to-action mapping. A 0-length list means the resource is
 * effectively read-only for the current actor.
 *
 * - `enabled: false` + `disabledReasonCode` means "show the affordance
 *    disabled with a tooltip explaining why" (NOT hide it).
 * - `requiresReason: true` means the confirmation modal must collect a
 *    non-empty reason string before invoking.
 *
 * Consumed by: every list/detail screen across all 4 apps (packets §3.5).
 */
export interface ResourceActionDescriptor {
  action: string;
  enabled: boolean;
  disabledReasonCode?: string;
  requiresReason?: boolean;
  riskLevel: ActionRiskLevel;
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-X15 — EmptyStateEnvelope
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Why a list response returned zero items. Backend must distinguish these
 * so the UI can render an appropriate empty-state visual + next-action
 * affordance per Q-X15.
 *
 * The `driver_not_eligible` reason is driver-app-specific (Q-DRV01) — UI
 * shows it as a distinct state from `no_data` so the driver understands
 * "no work for me right now" vs "I cannot receive work at all".
 */
export type EmptyReason =
  | "no_data"
  | "not_provisioned"
  | "fetch_failed"
  | "permission_denied"
  | "external_unavailable"
  | "driver_not_eligible"
  | "filtered_empty";

/**
 * Empty-state envelope accompanying any list response whose `items` is
 * empty. The optional `nextAction` is a `ResourceActionDescriptor` so the
 * UI can render a CTA in the empty state ("Configure SLA", "Issue API
 * key", etc.) when the reason is `not_provisioned`.
 */
export interface EmptyStateEnvelope {
  reason: EmptyReason;
  messageCode: string;
  nextAction?: ResourceActionDescriptor;
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-X09 / Q-X10 — ActionReceipt
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Receipt returned by every write action. `auditId` is the canonical
 * audit-trail identifier; the UI may surface a "View audit" deep link
 * (in-app for actions whose audit lives in the current app; otherwise
 * a `CrossAppResourceLink` to the owning app's `/audit?auditId=…`).
 *
 * `status: "accepted"` means the command was received but external
 * confirmation is pending (e.g. Q-TEN04 booking commands with
 * accepted+pending external dependency).
 */
export interface ActionReceipt {
  actionId: string;
  auditId: string;
  resourceType: string;
  resourceId: string;
  status: "accepted" | "completed" | "failed";
  message: string;
  requestId?: string;
  actorId?: string | null;
  actorType?: string;
  tenantId?: string | null;
  actionName?: string;
  createdAt?: string;
  nextActions?: ResourceActionDescriptor[];
  links?: CrossAppResourceLink[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-X03 — CrossAppResourceLink
// ─────────────────────────────────────────────────────────────────────────────

export const CROSS_APP_SURFACES = [
  "platform_admin",
  "ops_console",
  "tenant_console",
  "driver_app",
  "partner_booking",
  "bank_console",
] as const;
export type CrossAppSurface = (typeof CROSS_APP_SURFACES)[number];

export const CROSS_APP_TARGET_APPS = [
  "ops-console",
  "platform-admin",
  "tenant-console",
  "fleet-partner-portal",
  "bank-console",
] as const;
export type CrossAppTargetApp = (typeof CROSS_APP_TARGET_APPS)[number];

export const CROSS_APP_DEEP_LINK_PATTERNS = {
  platform_admin: ["/tenants/{tenantId}", "/partners/{entrySlug}"],
  ops_console: ["/dispatch/orders/{orderId}", "/complaints/{caseNo}"],
  tenant_console: ["/bookings/{bookingId}", "/approval-requests/{approvalRequestId}"],
  driver_app: ["drtsdriver://tasks/{taskId}"],
  partner_booking: ["/{entrySlug}"],
  bank_console: [
    "/bookings/{bookingId}",
    "/contracts/{contractId}",
    "/settlement-statements/{period}",
    "/program-usage",
  ],
} as const satisfies Record<CrossAppSurface, readonly string[]>;

/**
 * Cross-app deep link target. Phase 1 keeps the 4 apps as separate
 * deployments; cross-app navigation is deep-link to a different
 * deployed URL, opened in a new tab by default.
 *
 * Used by notifications (`UserNotificationRecord.resourceLink`),
 * action receipts (cross-app audit view), and inline cross-references
 * (e.g. ops-console revenue mismatch → platform-admin reconciliation).
 */
export interface CrossAppResourceLink {
  targetApp: CrossAppTargetApp;
  route: string;
  resourceType: string;
  resourceId: string;
  openMode: "new_tab" | "same_tab";
  label: string;
  requiredScopes?: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-X16 — Tenant Feature Visibility
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Scope behind the value the tenant currently sees for a given flag.
 */
export type TenantFeatureFlagScope = "global_default" | "tenant_override";

/**
 * Tenant-facing read model for a single feature flag. Platform remains the
 * write authority; tenant console only receives the effective value plus the
 * minimum governance context needed to explain rollout behavior.
 */
export interface TenantFeatureFlagVisibilityRecord {
  key: string;
  enabled: boolean;
  description: string;
  scope: TenantFeatureFlagScope;
  rolloutState: "steady" | "rolling_out";
  updatedAt: string;
  updatedBy: string | null;
  historyLink?: CrossAppResourceLink | null;
  availableActions: ResourceActionDescriptor[];
}

export type TenantFeatureFlagRecord = Omit<
  TenantFeatureFlagVisibilityRecord,
  "rolloutState"
> & {
  rolloutStatus: TenantFeatureFlagVisibilityRecord["rolloutState"];
};

/**
 * Read-scoped list envelope consumed by `/feature-flags` in tenant-console.
 */
export interface TenantFeatureFlagVisibilityList {
  items: TenantFeatureFlagVisibilityRecord[];
  availableActions: ResourceActionDescriptor[];
  refresh: UiRefreshMetadata;
  refreshTier: RefreshTier;
  emptyState?: EmptyStateEnvelope;
  notes: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-X05 / Q-X06 — UserNotificationRecord
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-user inbox notification. Distinct from the pre-existing
 * `NotificationRecord` (which is a channel-keyed legacy notice model).
 *
 * `eventType` follows the Q-X06 taxonomy. Examples:
 *   - admin/ops: `incident.critical.created`,
 *     `complaint.sla_breached`, `approval_request.created`,
 *     `reconciliation_issue.assigned`, `adapter.health.degraded`,
 *     `tenant.rollout_gate.ready`, `tenant.rollback_hold.enabled`
 *   - driver: `driver.task.offered`,
 *     `driver.task.accept_timeout_warning`,
 *     `driver.platform.reauth_required`, `driver.platform.sync_failed`,
 *     `driver.shift.end_reminder`, `driver.sos.acknowledged`
 *   - tenant/partner: `booking.created`, `booking.confirmed`,
 *     `booking.cancelled`, `booking.approval_required`,
 *     `booking.approval_approved`, `booking.approval_rejected`,
 *     `invoice.ready`, `webhook.delivery_failed`,
 *     `quota.threshold_warning`
 *
 * Cross-app notices from platform-admin (Q-ADM15 critical/maintenance
 * severity) target tenant/ops/driver audiences via the same record.
 *
 * Consumed by: bell icon + notification inbox in all 4 app shells
 * (driver-app additionally receives native push for `urgent` tier
 * events per Q-X02).
 */
export interface UserNotificationRecord {
  notificationId: string;
  recipientActorId: string;
  recipientRealm: UiActorRealm;
  tenantId?: string | null;
  severity: UiSeverity;
  eventType: string;
  title: string;
  message: string;
  resourceLink?: CrossAppResourceLink | null;
  readAt: string | null;
  createdAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-X07 / Q-X08 — SearchResultRecord
// ─────────────────────────────────────────────────────────────────────────────

/**
 * App-scoped cross-entity search result. Header search returns these
 * grouped by `category`. Per-app scope (per packets §3.8):
 *   - ops-console: orders, dispatch items, drivers, vehicles,
 *     complaints, incidents
 *   - platform-admin: tenants, partners, users, adapter registry,
 *     audit events
 *   - tenant-console: bookings, passengers, addresses, cost centers,
 *     invoices
 *   - driver-app: NOT applicable (no header search per Q-X07)
 *
 * Result categories must NOT be mixed into a single flat list per
 * Q-X08 — UI groups them.
 */
export interface SearchResultRecord {
  category: string;
  resourceType: string;
  resourceId: string;
  primaryLabel: string;
  secondaryLabel?: string;
  link: CrossAppResourceLink;
  matchedFields?: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// DriverOpsInstruction — Binding Contract §2 / UI Functional Contracts §3
// ─────────────────────────────────────────────────────────────────────────────

export const DRIVER_OPS_INSTRUCTION_KINDS = [
  "none",
  "reauth_required",
  "go_offline_required",
  "matching_suppressed",
  "incident_hold",
  "manual_fallback_pending",
  "sync_failed",
  "lost_race",
  "cancelled_by_platform",
  "proof_required",
  "contact_ops",
  "device_rebind_required",
] as const;
export type DriverOpsInstructionKind =
  (typeof DRIVER_OPS_INSTRUCTION_KINDS)[number];

/**
 * Ops/backend-issued instruction surfaced to the driver across workspace,
 * task inbox, trip detail, and platform presence (Binding Contract §2).
 */
export interface DriverOpsInstruction {
  instructionId: string;
  kind: DriverOpsInstructionKind;
  severity: "info" | "warning" | "critical";
  title: string;
  message: string;
  driverId: string;
  platformCode?: string | null;
  taskId?: string | null;
  orderId?: string | null;
  effectiveAt: string;
  expiresAt?: string | null;
  availableActions: ResourceActionDescriptor[];
  links?: CrossAppResourceLink[];
}

// ─────────────────────────────────────────────────────────────────────────────
// DriverMatchingSuppression — Binding Contract §3 / UI Functional Contracts §3
// ─────────────────────────────────────────────────────────────────────────────

export const DRIVER_MATCHING_SUPPRESSION_REASONS = [
  "shift_offline",
  "platform_offline",
  "platform_reauth_required",
  "driver_cert_invalid",
  "vehicle_ineligible",
  "incident_hold",
  "manual_ops_hold",
  "external_platform_suspension",
  "compliance_hold",
] as const;
export type DriverMatchingSuppressionReason =
  (typeof DRIVER_MATCHING_SUPPRESSION_REASONS)[number];

/**
 * Canonical public matching suppression record (Binding Contract §3).
 * Internal PG storage rows are mapped to this shape via a single canonical
 * mapper so legacy simplified fields never leak across API/UI boundaries.
 */
export interface DriverMatchingSuppression {
  suppressionId: string;
  driverId: string;
  platformCode: string | null;
  serviceBucket?: string | null;
  reason: DriverMatchingSuppressionReason;
  reasonMessage: string;
  status: "active" | "released";
  createdAt: string;
  releasedAt: string | null;
  createdByActorId: string | null;
  expiresAt?: string | null;
  releaseAction?: ResourceActionDescriptor | null;
  auditId?: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-TEN10 — TenantIntegrationReadinessSummary
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Readiness state for a single integration sub-system (API key,
 * webhook, notification routing, SLA profile, report job availability,
 * module enablement, partner entry).
 */
export interface TenantIntegrationReadinessItem {
  subSystem:
    | "api_keys"
    | "webhooks"
    | "notifications"
    | "sla"
    | "reports"
    | "modules"
    | "partner_entries";
  status: "ready" | "partial" | "not_provisioned" | "blocked";
  detail?: string;
  nextAction?: ResourceActionDescriptor;
}

/**
 * Aggregated tenant integration readiness response served by a single
 * endpoint (Q-TEN10 — `/api/tenant/integration-governance/readiness`).
 * Replaces the previously-implied 6+ parallel queries the UI would have
 * had to orchestrate.
 *
 * Consumed by: tenant-console `/integration-governance`.
 */
export interface TenantIntegrationReadinessSummary {
  tenantId: string;
  items: TenantIntegrationReadinessItem[];
  computedAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-TEN02 / Q-X01 / Q-X03 / Q-X13 / Q-X15 — TenantInvoice runtime list
// ─────────────────────────────────────────────────────────────────────────────

export interface TenantInvoiceRuntimeRecord extends TenantInvoiceRecord {
  availableActions: ResourceActionDescriptor[];
  deepLinks: CrossAppResourceLink[];
}

export interface TenantInvoiceListData {
  items: TenantInvoiceRuntimeRecord[];
  pageInfo: ApiPageInfo;
  refresh: UiRefreshMetadata;
  emptyState?: EmptyStateEnvelope;
}

// ─────────────────────────────────────────────────────────────────────────────
// Q-ADM05 — TenantRolloutStateMachineRecord
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Tenant rollout stage. Mirrors spec §7.4.2.
 */
export type TenantRolloutStage =
  | "sandbox"
  | "pilot"
  | "production"
  | "rollback_hold";

/**
 * Gate status for the current rollout stage.
 */
export type TenantRolloutGateStatus =
  | "pending"
  | "ready"
  | "approved"
  | "blocked";

/**
 * Snapshot of the rollout state machine for one tenant. Authoritative
 * source for the page chrome on `/tenants/[tenantId]` and for the
 * `tenant.rollout_gate.ready` / `tenant.rollback_hold.enabled`
 * notification events.
 *
 * Per Q-ADM06 the `cutoverOwner` / `rollbackOwner` references are
 * platform user records (with displayName snapshot at assignment time),
 * not free-text.
 *
 * Consumed by: platform-admin `/tenants/[tenantId]`,
 * `/tenant-governance`.
 */
export interface TenantRolloutStateMachineRecord {
  tenantId: string;
  stage: TenantRolloutStage;
  gateStatus: TenantRolloutGateStatus;
  cutoverOwnerUserId: string | null;
  cutoverOwnerDisplayName: string | null;
  rollbackOwnerUserId: string | null;
  rollbackOwnerDisplayName: string | null;
  rollbackPrepared: boolean;
  enteredStageAt: string;
  enteredGateAt: string;
  lastUpdatedBy: string;
  lastUpdatedAt: string;
  availableActions: ResourceActionDescriptor[];
}
