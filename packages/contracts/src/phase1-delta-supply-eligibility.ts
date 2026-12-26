// Phase 1 delta contracts: fleet-partner supply self-onboarding, exact service
// product eligibility, mobile heartbeat durability, and operations reporting.
//
// Source of truth:
//   docs/02-architecture/phase1_delta_sd_supply_eligibility_mobile_reporting_20260619.md
//   §2 Contracts 設計
//
// This module declares the contract shapes and the pure rules that several apps
// must share. Service logic, command wiring, and persistence are implemented by
// the downstream execution waves.

import {
  BUSINESS_DISPATCH_SUBTYPES,
  PHASE1_SERVICE_BUCKETS,
  SERVICE_PRODUCT_TYPES,
  type Phase1ServiceBucket,
} from "./index";

// ---------------------------------------------------------------------------
// §2.1 Supply Submission
// ---------------------------------------------------------------------------

export type SupplySubmissionType =
  | "driver_onboarding"
  | "vehicle_onboarding"
  | "insurance_update"
  | "contract_update"
  | "driver_affiliation"
  | "vehicle_affiliation"
  | "profile_correction";

export const SUPPLY_RENEWAL_SUBMISSION_TYPES = [
  "insurance_update",
  "contract_update",
  "profile_correction",
] as const;

export type SupplyRenewalSubmissionType =
  (typeof SUPPLY_RENEWAL_SUBMISSION_TYPES)[number];

export function isSupplyRenewalSubmissionType(
  value: unknown,
): value is SupplyRenewalSubmissionType {
  return (
    typeof value === "string" &&
    (SUPPLY_RENEWAL_SUBMISSION_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Codes that are not formal product codes (SERVICE_PRODUCT_TYPES) but are
 * accepted from, or already stored in, supply drafts. Keys are lower case.
 */
const INFORMAL_SERVICE_CODE_BUCKETS: ReadonlyMap<string, Phase1ServiceBucket> =
  new Map([
    // Fleet portal options
    ["business_dispatch", "business_dispatch"],
    ["airport_transfer", "business_dispatch"],
    ["insurance_replacement", "business_dispatch"],
    ["travel_partner", "business_dispatch"],
    // Short codes in review seeds and fixtures
    ["business", "business_dispatch"],
    ["airport", "business_dispatch"],
    ["realtime", "standard_taxi"],
    ["standard_taxi", "standard_taxi"],
    ["taxi", "standard_taxi"],
    // Named by the earlier rule; no draft that uses them is known
    ["premium", "business_dispatch"],
    ["premium_taxi", "business_dispatch"],
  ]);

// The lists come from ./index, which re-exports this module, so they may only
// be read when the function runs and not while the modules are loading.
function serviceCodeBucket(code: string): Phase1ServiceBucket | undefined {
  const normalized = code.trim().toLowerCase();
  const isIn = (codes: readonly string[]) => codes.includes(normalized);
  if (isIn(BUSINESS_DISPATCH_SUBTYPES)) return "business_dispatch";
  if (isIn(SERVICE_PRODUCT_TYPES)) return "standard_taxi";
  return INFORMAL_SERVICE_CODE_BUCKETS.get(normalized);
}

/**
 * Service categories that approving a submission writes to the official driver,
 * vehicle and contract records: every category the codes cover, in the order of
 * PHASE1_SERVICE_BUCKETS. An unlisted code adds no category, and codes that
 * cover none are approved as standard taxi. This is the only copy of the rule:
 * approval and the review page's comparison must keep calling it so they cannot
 * disagree.
 */
export function mapServiceProductCodesToBuckets(
  serviceProductCodes: readonly string[],
): Phase1ServiceBucket[] {
  const covered = new Set(serviceProductCodes.map(serviceCodeBucket));
  const buckets = PHASE1_SERVICE_BUCKETS.filter((bucket) =>
    covered.has(bucket),
  );
  return buckets.length > 0 ? buckets : ["standard_taxi"];
}

export type SupplySubmissionStatus =
  | "draft"
  | "submitted"
  | "in_review"
  | "needs_revision"
  | "approved"
  | "rejected"
  | "withdrawn";

export interface SupplySubmissionRecord {
  submissionId: string;
  fleetPartnerId: string;
  submissionType: SupplySubmissionType;
  status: SupplySubmissionStatus;
  revisionNo: number;

  subjectDriverId: string | null;
  subjectVehicleId: string | null;

  submittedBy: string | null;
  submittedAt: string | null;
  reviewStartedBy: string | null;
  reviewStartedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;

  reviewReasonCode: string | null;
  reviewComment: string | null;

  canonicalDriverId: string | null;
  canonicalVehicleId: string | null;
  canonicalContractId: string | null;
  canonicalPolicyId: string | null;

  createdAt: string;
  updatedAt: string;
}

export interface SupplyReviewActionCommand {
  expectedRevisionNo: number;
  reasonCode: string;
  comment?: string | null;
}

export interface CreateSupplyRenewalDraftCommand {
  submissionType: SupplyRenewalSubmissionType;
  subjectDriverId?: string | null;
  subjectVehicleId?: string | null;
  driverDraft?: Partial<Omit<DriverSupplyDraft, "submissionId">> | null;
  vehicleDraft?: Partial<Omit<VehicleSupplyDraft, "submissionId">> | null;
}

export interface UpdateSupplyRenewalDraftCommand {
  expectedRevisionNo: number;
  driverDraft?: Partial<Omit<DriverSupplyDraft, "submissionId">> | null;
  vehicleDraft?: Partial<Omit<VehicleSupplyDraft, "submissionId">> | null;
}

export interface FleetSupplyRenewalTargetDriver {
  driverId: string;
  fleetPartnerId: string;
  name: string;
  mobile: string;
  professionalDriverLicenseNo: string;
  professionalDriverLicenseExpiry: string;
  taxiDriverRegistrationNo: string;
  taxiDriverRegistrationArea: string;
  taxiDriverRegistrationExpiry: string;
  supportedServiceProductCodes: string[];
  lifecycleStatus: string;
  licensesValid: boolean;
  ready: boolean;
  reasonCodes: SupplyReadinessReasonCode[];
}

export interface FleetSupplyRenewalTargetVehicle {
  vehicleId: string;
  fleetPartnerId: string;
  /** Current persisted rows for this fleet and vehicle, including expired or
   * inactive history. Absence never proves an affiliation still exists. */
  affiliations?: VehicleFleetAffiliationRecord[];
  plateNo: string;
  licenseType: string;
  brand: string | null;
  model: string | null;
  modelYear: number | null;
  seatCount: number;
  luggageCapacity: number;
  businessArea: string;
  supportedServiceProductCodes: string[];
  airportTransferEligible: boolean;
  fixedFareAllowed: boolean;
  doorCount: number | null;
  color: string | null;
  supplyLifecycle: string;
  activeContractId: string | null;
  activeContractStatus: string | null;
  activeContractEndAt: string | null;
  activePolicyId: string | null;
  activePolicyNo: string | null;
  activePolicyStatus: string | null;
  activePolicyEndAt: string | null;
  ready: boolean;
  reasonCodes: SupplyReadinessReasonCode[];
}

export interface FleetSupplyRenewalTargetsResponse {
  fleetPartnerId: string;
  drivers: FleetSupplyRenewalTargetDriver[];
  vehicles: FleetSupplyRenewalTargetVehicle[];
}

// ---------------------------------------------------------------------------
// §2.2 Driver Submission
// ---------------------------------------------------------------------------

export type DriverOnboardingChannel = "email" | "sms";

export type DriverOnboardingStatus =
  | "queued"
  | "sending"
  | "accepted"
  | "delivered"
  | "failed"
  | "uncertain"
  | "skipped"
  | "expired";

export interface DriverOnboardingDeliverySummary {
  channel: DriverOnboardingChannel;
  status: DriverOnboardingStatus;
  maskedRecipient: string | null;
  reasonCode: string | null;
}

export interface DriverSupplyDraft {
  submissionId: string;
  name: string;
  mobile: string;
  email?: string | null;

  professionalDriverLicenseNo: string;
  professionalDriverLicenseExpiry: string;

  taxiDriverRegistrationNo: string;
  taxiDriverRegistrationArea: string;
  taxiDriverRegistrationExpiry: string;

  supportedServiceProductCodes: string[];
  preferredVehicleSubmissionId: string | null;
}

// ---------------------------------------------------------------------------
// §2.3 Vehicle Submission
// ---------------------------------------------------------------------------

export interface VehicleSupplyDraft {
  submissionId: string;
  plateNo: string;
  licenseType: string;

  brand: string | null;
  model: string | null;
  modelYear: number | null;

  seatCount: number;
  luggageCapacity: number;
  businessArea: string;

  supportedServiceProductCodes: string[];
  airportTransferEligible: boolean;
  fixedFareAllowed: boolean;

  currentDriverSubmissionId: string | null;
  doorCount: number | null;
  color: string | null;
}

// ---------------------------------------------------------------------------
// §2.4 Document
// ---------------------------------------------------------------------------

export type SupplyDocumentType =
  | "professional_driver_license"
  | "taxi_driver_registration"
  | "vehicle_registration"
  | "insurance_policy"
  | "fleet_participation_contract"
  | "driver_management_contract"
  | "vehicle_management_contract"
  | "other";

export type SupplyDocumentReviewStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired";

export interface SupplyDocumentRecord {
  documentId: string;
  fleetPartnerId: string;
  submissionId: string;

  documentType: SupplyDocumentType;
  fileObjectKey: string;
  originalFileName: string;
  contentType: string;
  fileSize: number;
  checksumSha256: string;

  effectiveFrom: string | null;
  effectiveUntil: string | null;

  reviewStatus: SupplyDocumentReviewStatus;
  reviewComment: string | null;

  uploadedBy: string;
  uploadedAt: string;
}

// ---------------------------------------------------------------------------
// §2.5 Vehicle Fleet Affiliation
// ---------------------------------------------------------------------------

export type VehicleFleetAffiliationType =
  | "owned_by"
  | "managed_by"
  | "contracted_under";

export interface VehicleFleetAffiliationRecord {
  affiliationId: string;
  vehicleId: string;
  fleetPartnerId: string;
  affiliationType: VehicleFleetAffiliationType;

  effectiveFrom: string;
  effectiveUntil: string | null;
  status: "active" | "inactive";

  sourceSubmissionId: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// §2.6 Readiness
// ---------------------------------------------------------------------------

export type SupplyReadinessState = "ready" | "not_ready" | "suspended";

export type SupplyReadinessReasonCode =
  | "DRIVER_LICENSE_MISSING"
  | "DRIVER_LICENSE_EXPIRED"
  | "DRIVER_REGISTRATION_MISSING"
  | "DRIVER_REGISTRATION_EXPIRED"
  | "VEHICLE_DOCUMENT_MISSING"
  | "INSURANCE_MISSING"
  | "INSURANCE_EXPIRED"
  | "CONTRACT_MISSING"
  | "CONTRACT_INACTIVE"
  | "DRIVER_REGISTRY_MISSING"
  | "VEHICLE_REGISTRY_MISSING"
  | "DRIVER_AFFILIATION_MISSING"
  | "VEHICLE_AFFILIATION_MISSING"
  | "SERVICE_PRODUCT_NOT_SUPPORTED"
  | "TRAINING_REQUIRED"
  | "FLEET_PARTNER_INACTIVE"
  | "MANUALLY_SUSPENDED";

export interface SupplyReadinessRecord {
  subjectType: "driver" | "vehicle" | "driver_vehicle_pair";
  subjectId: string;
  state: SupplyReadinessState;
  reasonCodes: SupplyReadinessReasonCode[];
  evaluatedAt: string;
  policyVersion: string;
}

// ---------------------------------------------------------------------------
// §2.7 Exact Service Product Context
// ---------------------------------------------------------------------------

export interface ExactServiceProductContext {
  serviceProductId: string;
  serviceProductCode: string;
  serviceProductVersion: string;
  serviceBucket: "standard_taxi" | "business_dispatch";
  resolvedBy:
    | "tenant_program"
    | "partner_program"
    | "ops_selection"
    | "external_adapter";
  sourceProgramId: string | null;
  sourcePlatform: string | null;
}

// ---------------------------------------------------------------------------
// §2.8 Eligibility Decision
// ---------------------------------------------------------------------------

export type EligibilityDecision =
  | "eligible"
  | "conditionally_eligible"
  | "ineligible";

export interface RuntimeEligibilityDecisionRecord {
  decisionId: string;
  orderId: string;
  dispatchJobId: string;
  driverId: string;
  vehicleId: string;

  serviceProductId: string;
  serviceProductCode: string;
  policyVersion: string;

  decision: EligibilityDecision;
  hardReasonCodes: string[];
  softReasonCodes: string[];
  missingRequirements: string[];

  locationState: "fresh" | "stale" | "low_accuracy" | "missing";
  evaluatedAt: string;
}

export interface DispatchCandidateEligibilityDecoration {
  serviceProductContext: {
    serviceProductId: string;
    serviceProductCode: string;
    policyVersion: string;
    evaluatedAt: string;
  };
  eligibilityDecision: EligibilityDecision;
  hardReasonCodes: string[];
  softReasonCodes: string[];
  missingRequirements: string[];
  locationState: "fresh" | "stale" | "low_accuracy" | "missing";
}

// ---------------------------------------------------------------------------
// §2.9 Mobile Heartbeat
// ---------------------------------------------------------------------------

export interface DriverLocationHeartbeatEnvelope {
  eventId: string;
  deviceId: string;
  driverId: string;
  vehicleId: string | null;
  taskId: string | null;

  sequenceNo: number;
  recordedAt: string;

  lat: number;
  lng: number;
  accuracyM: number | null;

  workState:
    | "offline"
    | "available"
    | "assigned"
    | "enroute"
    | "arrived"
    | "on_trip"
    | "incident";

  appState: "foreground" | "background";
  transportMode: "foreground" | "background";
  networkType: "wifi" | "cellular" | "offline" | "unknown";
}

export interface DriverLocationHeartbeatAck {
  eventId: string;
  accepted: boolean;
  duplicate: boolean;
  currentLocationUpdated: boolean;
  serverReceivedAt: string;
}

export interface DriverLocationHeartbeatBatchRequest {
  items: DriverLocationHeartbeatEnvelope[];
}

export interface DriverLocationHeartbeatBatchResponse {
  items: DriverLocationHeartbeatAck[];
}

export type DriverLocationFreshness =
  | "fresh"
  | "stale"
  | "low_accuracy"
  | "missing";

export interface DriverTrackingStatus {
  driverId: string;
  locationFreshness: DriverLocationFreshness;
  currentLocation: {
    driverId: string;
    lat: number;
    lng: number;
    accuracyM: number | null;
    recordedAt: string;
    updatedAt: string;
  } | null;
  currentVehicleId: string | null;
  currentTaskId: string | null;
  trackingState: DriverLocationHeartbeatEnvelope["workState"] | null;
  appState: DriverLocationHeartbeatEnvelope["appState"] | null;
  transportMode: DriverLocationHeartbeatEnvelope["transportMode"] | null;
  networkType: DriverLocationHeartbeatEnvelope["networkType"] | null;
  lastEventId: string | null;
  lastDeviceId: string | null;
  lastSequenceNo: number | null;
  lastHeartbeatRecordedAt: string | null;
  lastHeartbeatReceivedAt: string | null;
  lastSuccessfulUploadAt: string | null;
}

// ---------------------------------------------------------------------------
// §2.10 Reporting Types
// ---------------------------------------------------------------------------

export interface DispatchDailyRecord {
  serviceDate: string;
  orderId: string;
  orderNo: string;

  orderSource: string;
  tenantId: string | null;
  partnerId: string | null;

  serviceProductCode: string;
  requestedAt: string;
  reservationTime: string | null;

  pickupAddressSnapshot: string;
  dropoffAddressSnapshot: string | null;

  firstDispatchAt: string | null;
  firstAssignedAt: string | null;

  finalDriverId: string | null;
  finalVehicleId: string | null;
  finalPlateNo: string | null;

  etaSecondsAtAssignment: number | null;
  arrivedPickupAt: string | null;
  tripStartedAt: string | null;
  tripCompletedAt: string | null;

  finalStatus: string;
  redispatchCount: number;
  cancellationReason: string | null;
  complaintCount: number;

  generatedAt: string;
}

export const DISPATCHABLE_SUPPLY_SNAPSHOT_SOURCE_HEALTH = [
  "complete",
  "location_missing",
  "location_stale",
  "location_low_accuracy",
] as const;
export type DispatchableSupplySnapshotSourceHealth =
  (typeof DISPATCHABLE_SUPPLY_SNAPSHOT_SOURCE_HEALTH)[number];

export interface DispatchableSupplySnapshotRecord {
  snapshotAt: string;
  businessArea: string;
  serviceProductCode: string;

  dispatchableVehicleCount: number;
  availableDriverCount: number;

  sourceHealth: DispatchableSupplySnapshotSourceHealth;
  generatedAt: string;
}

export interface SixMonthMonthlyOperationsSummary {
  periodMonth: string;
  from: string;
  to: string;

  businessArea: string | null;
  serviceProductCode: string | null;

  demandRequestCount: number;
  actualDispatchCount: number;
  completedTripCount: number;
  cancelledOrderCount: number;

  /**
   * Sample-weighted dispatchable vehicle average across valid complete
   * snapshots in the month. `null` when `validSnapshotCount === 0` (未提供);
   * numeric `0` only when at least one valid complete snapshot measured zero
   * vehicles.
   */
  averageDispatchableVehicleCount: number | null;
  validSnapshotCount: number;
  expectedSnapshotCount: number;
  snapshotCoverageRate: number;

  complaintCount: number;
  complaintsByCategory: Record<string, number>;

  lateArrivalThresholdMinutes?: number;
  onTimeTripCount?: number;
  lateTripCount?: number;
  noShowTripCount?: number;
  punctualityUnknownTripCount?: number;

  complaintCreatedLowRatingAutoCount?: number;
  complaintCreatedManualCount?: number;
  complaintClosedLowRatingAutoCount?: number;
  complaintClosedManualCount?: number;
  complaintOverdueLowRatingAutoCount?: number;
  complaintOverdueManualCount?: number;
  complaintStatisticsAsOf?: string;

  generatedAt: string;
}

export interface SixMonthOperationsSummary {
  from: string;
  to: string;

  businessArea: string | null;
  serviceProductCode: string | null;

  demandRequestCount: number;
  actualDispatchCount: number;
  completedTripCount: number;
  cancelledOrderCount: number;

  /**
   * Sample-weighted dispatchable vehicle average across valid complete
   * snapshots in the window. `null` when `validSnapshotCount === 0` (未提供);
   * numeric `0` only when at least one valid complete snapshot measured zero
   * vehicles.
   */
  averageDispatchableVehicleCount: number | null;
  validSnapshotCount: number;
  expectedSnapshotCount: number;
  snapshotCoverageRate: number;

  complaintCount: number;
  complaintsByCategory: Record<string, number>;

  /**
   * Bureau R10 (未準時／未到). The four counts partition the assigned trips
   * (`actualDispatchCount`); see LATE_ARRIVAL_THRESHOLD_MINUTES. The R10 / R09
   * fields are derived by the preview; a row without them has no such figure
   * (未提供), never zero.
   */
  lateArrivalThresholdMinutes?: number;
  onTimeTripCount?: number;
  lateTripCount?: number;
  noShowTripCount?: number;
  punctualityUnknownTripCount?: number;

  /**
   * Bureau R09 distinct-case totals over the window's Asia/Taipei months.
   * Per-month figures are in `drilldown.complaintMonthlyStatistics`.
   */
  complaintCreatedLowRatingAutoCount?: number;
  complaintCreatedManualCount?: number;
  complaintClosedLowRatingAutoCount?: number;
  complaintClosedManualCount?: number;
  complaintOverdueLowRatingAutoCount?: number;
  complaintOverdueManualCount?: number;
  /** Reference time for complaint `overdue` (SLA due passed, not closed). */
  complaintStatisticsAsOf?: string;

  /**
   * Six consecutive monthly detail rows generated from the same canonical
   * source snapshot and rebuild batch as this summary row.
   */
  monthlySummaries?: SixMonthMonthlyOperationsSummary[];

  /**
   * Source order / case ids behind every figure above. Returned by the
   * preview API (and its JSON export); file exports carry the counts only.
   */
  drilldown?: OperationsSummaryDrilldown;

  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Bureau R10 punctuality (未準時／未到) and R09 monthly complaint statistics
// ---------------------------------------------------------------------------

/**
 * 未準時: the recorded pickup arrival is more than this many minutes after the
 * reference time — the reservation window start for scheduled (reservation)
 * orders, or first assignment time + ETA committed at assignment for
 * immediate orders. Exactly this many minutes is still on time.
 */
export const LATE_ARRIVAL_THRESHOLD_MINUTES = 5;

export const OPERATIONS_PUNCTUALITY_DEFINITION_VERSION = "bureau-r10-v1";

/**
 * Every assigned trip of the window falls in exactly one outcome.
 * `no_show` (未到): the order was assigned, finally cancelled and has no
 * recorded pickup arrival. `unknown`: a canonical timestamp needed for the
 * comparison is missing; such a trip is never counted as on time.
 */
export const OPERATIONS_PUNCTUALITY_OUTCOMES = [
  "on_time",
  "late",
  "no_show",
  "unknown",
] as const;
export type OperationsPunctualityOutcome =
  (typeof OPERATIONS_PUNCTUALITY_OUTCOMES)[number];

export interface OperationsPunctualityMetrics {
  definitionVersion: string;
  lateArrivalThresholdMinutes: number;

  /** Orders with a recorded first assignment (same set as actualDispatchCount). */
  assignedTripCount: number;
  onTimeTripCount: number;
  lateTripCount: number;
  noShowTripCount: number;
  unknownTripCount: number;

  onTimeOrderIds: string[];
  lateOrderIds: string[];
  noShowOrderIds: string[];
  unknownOrderIds: string[];
}

export const COMPLAINT_STATISTICS_TIME_ZONE = "Asia/Taipei";

export interface ComplaintMonthlyCounts {
  /** Cases created in the month. */
  createdCount: number;
  /** Cases with a `case_closed` timeline entry in the month. */
  closedCount: number;
  /** Cases whose SLA due falls in the month, has passed, and are not closed. */
  overdueCount: number;

  createdCaseNos: string[];
  closedCaseNos: string[];
  overdueCaseNos: string[];
}

export interface ComplaintMonthlyCategoryCounts extends ComplaintMonthlyCounts {
  category: string;
}

export interface OperationsSummaryDrilldown {
  punctuality: OperationsPunctualityMetrics;
  complaintMonthlyStatistics: ComplaintMonthlyStatistic[];
  monthlySummaries?: SixMonthMonthlyOperationsSummary[];
}

export interface ComplaintMonthlyStatistic {
  /** YYYY-MM in the Asia/Taipei calendar. */
  periodMonth: string;
  timeZone: typeof COMPLAINT_STATISTICS_TIME_ZONE;

  /** Cases created automatically from a low passenger rating. */
  lowRatingAuto: ComplaintMonthlyCounts;
  /** Every other case (manual intake), with its per-category split. */
  manual: ComplaintMonthlyCounts;
  manualByCategory: ComplaintMonthlyCategoryCounts[];
}
