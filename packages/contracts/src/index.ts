export type {
  TenantInvoiceMailReceipt,
  TenantInvoiceMailView,
} from "./invoice-mail";
import type {
  BookingRequirements,
  BookingQualification,
} from "./booking-requirements";
export * from "./booking-requirements";
export * from "./subsidy-rule";
import type { PassengerServiceSelection } from "./passenger-app";
import type { OpsJobRoleAssignment, OpsJobRoleChange } from "./ops-job-roles";
import { PLATFORM_CODES } from "./platform-codes";
import type { PlatformCode } from "./platform-codes";
export * from "./iam-contracts";
export * from "./idempotency";
import type { EligibilityDecision } from "./phase1-delta-supply-eligibility";
import type {
  SandboxAuthorizationStatus,
  SandboxComplianceSnapshotRecord,
} from "./phase2-tesla-fsd-sandbox";
import type { PartnerType } from "./referral-channel";
import type {
  ActionReceipt,
  CrossAppResourceLink,
  DriverMatchingSuppression,
  DriverOpsInstruction,
  EmptyStateEnvelope,
  RefreshTier,
  ResourceActionDescriptor,
  UiRefreshMetadata,
} from "./ui-runtime";
import type {
  PassengerDisclosureRequirementSnapshot,
  RecordPassengerAcknowledgementCommand,
  SandboxDispatchAssignmentSnapshot,
} from "./phase2-tesla-fsd-sandbox";

export * from "./referral-channel";
export * from "./passenger-fee-disclosure";
export type {
  RequestSandboxRegulatorCaseExportCommand,
  SandboxFulfillmentProjectionView,
  SandboxRegulatorCaseAccessLogRecord,
  SandboxRegulatorCaseBundleState,
  SandboxRegulatorCaseNotificationState,
  SandboxRegulatorCaseSummary,
  SandboxRegulatorCaseView,
} from "./phase2-tesla-fsd-sandbox";

export const ORDER_DOMAINS = ["owned", "forwarded"] as const;
export type OrderDomain = (typeof ORDER_DOMAINS)[number];

export const PHASE1_SERVICE_BUCKETS = [
  "standard_taxi",
  "business_dispatch",
] as const;
export type Phase1ServiceBucket = (typeof PHASE1_SERVICE_BUCKETS)[number];

export const FUTURE_SERVICE_BUCKETS = ["av_pilot"] as const;
export type FutureServiceBucket = (typeof FUTURE_SERVICE_BUCKETS)[number];

export const SERVICE_BUCKETS = [
  "standard_taxi",
  "business_dispatch",
  "av_pilot",
] as const;
export type ServiceBucket = (typeof SERVICE_BUCKETS)[number];

export const FORWARDER_ROUTING_SERVICE_BUCKETS = [...SERVICE_BUCKETS] as const;
export type ForwarderRoutingServiceBucket =
  (typeof FORWARDER_ROUTING_SERVICE_BUCKETS)[number];

export const SERVICE_BUCKET_CATALOGS = {
  phase1: PHASE1_SERVICE_BUCKETS,
  future: FUTURE_SERVICE_BUCKETS,
  routing: FORWARDER_ROUTING_SERVICE_BUCKETS,
} as const;

export const DISPATCH_SEMANTICS = [
  "realtime",
  "reservation",
  "queue",
  "forwarder_broadcast",
] as const;
export type DispatchSemantics = (typeof DISPATCH_SEMANTICS)[number];

export const BUSINESS_DISPATCH_SUBTYPES = [
  "credit_card_airport_transfer",
  "enterprise_dispatch",
  "insurance_replacement_vehicle",
  "travel_agency_transfer",
] as const;
export type BusinessDispatchSubtype =
  (typeof BUSINESS_DISPATCH_SUBTYPES)[number];

export const SERVICE_PRODUCT_TYPES = [
  "taxi_realtime",
  "taxi_reservation",
  "enterprise_dispatch",
  "credit_card_airport_transfer",
  "insurance_replacement_vehicle",
  "travel_agency_transfer",
  "third_party_forwarded_order",
] as const;
export type ServiceProductType = (typeof SERVICE_PRODUCT_TYPES)[number];

export type GeoPoint = {
  lat: number;
  lng: number;
};

export const GEO_COORDINATE_SOURCES = [
  "provider_candidate",
  "manual_pin",
  "saved_address",
  "reverse_geocode",
  "external_platform",
  "legacy_text",
] as const;
export type GeoCoordinateSource = (typeof GEO_COORDINATE_SOURCES)[number];

export const GEO_GEOCODE_CONFIDENCE_LEVELS = [
  "exact",
  "interpolated",
  "approximate",
  "manual",
  "unknown",
] as const;
export type GeoGeocodeConfidence =
  (typeof GEO_GEOCODE_CONFIDENCE_LEVELS)[number];

export const GEO_RESOLUTION_SURFACES = [
  "api",
  "callcenter",
  "ops_console",
  "platform_admin",
  "tenant_console",
  "tenant_portal",
  "concierge_portal",
  "partner_booking",
  "passenger_entry",
  "driver_app",
  "unknown",
] as const;
export type GeoResolutionSurface = (typeof GEO_RESOLUTION_SURFACES)[number];

export interface GeoCoordinateProvenance {
  coordinateSource: GeoCoordinateSource;
  geocodeProvider?: string | null;
  geocodeConfidence?: GeoGeocodeConfidence | null;
  providerCandidateId?: string | null;
  placeId?: string | null;
  coordinateAccuracyM?: number | null;
  selectedByActorId?: string | null;
  selectedAt?: string | null;
  pinnedByActorId?: string | null;
  pinnedAt?: string | null;
  manualOverrideReason?: string | null;
  surface?: GeoResolutionSurface | null;
}

export interface GeocodeCandidate {
  candidateId: string;
  provider: string;
  providerCandidateId?: string | null;
  placeId?: string | null;
  displayName: string;
  address: string;
  normalizedAddress?: string | null;
  district?: string | null;
  locality?: string | null;
  countryCode?: string | null;
  location?: GeoPoint | null;
  confidence: GeoGeocodeConfidence;
  accuracyM?: number | null;
  metadata?: Record<string, unknown>;
}

export interface SearchGeoQuery {
  q: string;
  near?: GeoPoint | null;
  locale?: string;
  limit?: number;
  surface?: GeoResolutionSurface;
  requestedByActorId?: string | null;
}

export interface ResolveAddressCommand {
  candidateId?: string | null;
  providerCandidateId?: string | null;
  placeId?: string | null;
  addressText: string;
  selectedPoint?: GeoPoint | null;
  selectedByActorId?: string | null;
  surface: GeoResolutionSurface;
  manualOverrideReason?: string | null;
}

export interface ReverseGeocodeCommand {
  location: GeoPoint;
  locale?: string;
  surface: GeoResolutionSurface;
  requestedByActorId?: string | null;
}

export interface GeoSearchResponse {
  candidates: GeocodeCandidate[];
  provider: string;
  generatedAt: string;
  degraded?: boolean;
  reasonCode?: string | null;
}

export interface GeoResolveResponse {
  address: ResolvedAddressPayload;
  candidate?: GeocodeCandidate | null;
  provider: string;
  resolvedAt: string;
}

export interface GeoReverseResponse {
  address: ResolvedAddressPayload;
  provider: string;
  resolvedAt: string;
}

export const GEO_ROUTE_TRAVEL_MODES = ["drive", "two_wheeler", "walk"] as const;
export type GeoRouteTravelMode = (typeof GEO_ROUTE_TRAVEL_MODES)[number];

export interface AirportTransferRouteIntent {
  direction: "pickup" | "dropoff";
}

export interface EvaluateAirportTransferRouteCommand extends AirportTransferRouteIntent {
  pickup: GeoPoint;
  dropoff: GeoPoint;
  requestedAt?: string;
}

export interface ComputeGeoRouteCommand {
  origin: GeoPoint;
  destination: GeoPoint;
  airportTransfer?: AirportTransferRouteIntent;
  travelMode?: GeoRouteTravelMode;
  locale?: string;
  requestedByActorId?: string | null;
}

export interface GeoRouteResponse {
  serviceAreaEvaluation?: ServiceAreaEvaluationResult;
  provider: string;
  distanceMeters: number;
  durationSeconds: number;
  encodedPolyline: string | null;
  generatedAt: string;
}

export const GEO_PROVIDER_MODES = ["mock", "external", "disabled"] as const;
export type GeoProviderMode = (typeof GEO_PROVIDER_MODES)[number];

export const GEO_PROVIDER_OPERATIONAL_STATUSES = [
  "healthy",
  "degraded",
  "unhealthy",
] as const;
export type GeoProviderOperationalStatus =
  (typeof GEO_PROVIDER_OPERATIONAL_STATUSES)[number];

export const GEO_PROVIDER_HEALTH_CHECK_STATUSES = [
  "pass",
  "warn",
  "fail",
] as const;
export type GeoProviderHealthCheckStatus =
  (typeof GEO_PROVIDER_HEALTH_CHECK_STATUSES)[number];

export const GEO_PROVIDER_QUOTA_STATUSES = [
  "unknown",
  "healthy",
  "warning",
  "critical",
] as const;
export type GeoProviderQuotaStatus =
  (typeof GEO_PROVIDER_QUOTA_STATUSES)[number];

export interface GeoProviderHealthCheck {
  name: string;
  status: GeoProviderHealthCheckStatus;
  message: string;
}

export interface GeoProviderHealthResponse {
  provider: string;
  mode: GeoProviderMode;
  status: GeoProviderOperationalStatus;
  environment: string;
  generatedAt: string;
  failClosed: boolean;
  mockAllowed: boolean;
  requiredSecretNames: string[];
  missingSecretNames: string[];
  quota: {
    dailyLimit: number | null;
    minuteLimit: number | null;
    dailyUsed: number | null;
    minuteUsed: number | null;
    usagePercent: number | null;
    status: GeoProviderQuotaStatus;
    warningThresholdPercent: number;
    criticalThresholdPercent: number;
    policy: "mock_unlimited" | "provider_enforced";
  };
  keyRestrictions: {
    browserAllowedOrigins: string[];
    mobileBundleIds: string[];
    mobilePackageNames: string[];
    serverKeyConfigured: boolean;
    browserKeyConfigured: boolean;
  };
  checks: GeoProviderHealthCheck[];
}

export function isValidLatitude(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= -90 &&
    value <= 90
  );
}

export function isValidLongitude(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= -180 &&
    value <= 180
  );
}

export function isValidGeoPoint(value: unknown): value is GeoPoint {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<GeoPoint>;
  return isValidLatitude(candidate.lat) && isValidLongitude(candidate.lng);
}

export function hasAddressCoordinates(
  value: Pick<AddressPayload, "lat" | "lng"> | null | undefined,
): boolean {
  return isValidLatitude(value?.lat) && isValidLongitude(value?.lng);
}

export function hasAddressCoordinateProvenance(
  value: AddressPayload | null | undefined,
): boolean {
  if (!hasAddressCoordinates(value)) {
    return false;
  }
  return Boolean(
    value?.coordinateSource ||
    value?.geocodeProvider ||
    value?.placeId ||
    value?.pinnedByActorId ||
    value?.pinnedAt,
  );
}

export type GeoPolygon = {
  type: "polygon";
  coordinates: GeoPoint[];
  holes?: GeoPoint[][];
};

export type GeoCircle = {
  type: "circle";
  center: GeoPoint;
  radiusMeters: number;
};

export type ServiceAreaGeometry = GeoPolygon | GeoCircle;

export const SERVICE_AREA_RECORD_STATUSES = [
  "draft",
  "review",
  "active",
  "retired",
] as const;
export type ServiceAreaRecordStatus =
  (typeof SERVICE_AREA_RECORD_STATUSES)[number];

export interface ServiceAreaBoundaryRecord {
  serviceAreaId: string;
  areaCode: string;
  displayName: string;
  status: ServiceAreaRecordStatus;
  geometry: ServiceAreaGeometry;
  serviceProductTypes: ServiceProductType[];
  effectiveFrom: string;
  effectiveUntil: string | null;
  version: number;
  /** Operator-published airport identity, when present: airportIataCode (3 uppercase letters). */
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export const STOP_POLICY_DIRECTIONS = ["pickup", "dropoff", "both"] as const;
export type StopPolicyDirection = (typeof STOP_POLICY_DIRECTIONS)[number];

export const STOP_POLICY_EFFECTS = ["allow", "deny", "manual_review"] as const;
export type StopPolicyEffect = (typeof STOP_POLICY_EFFECTS)[number];

export interface StopPolicyRecord {
  stopPolicyId: string;
  policyCode: string;
  displayName: string;
  status: ServiceAreaRecordStatus;
  direction: StopPolicyDirection;
  effect: StopPolicyEffect;
  geometry: ServiceAreaGeometry;
  serviceAreaCodes: string[];
  serviceProductTypes: ServiceProductType[];
  reasonCode: string;
  reasonMessage: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  version: number;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export type ServiceAreaEvaluationStopKind = "pickup" | "dropoff";

export interface ServiceAreaEvaluationStop {
  kind: ServiceAreaEvaluationStopKind;
  location: GeoPoint;
}

export interface EvaluateServiceAreaCommand {
  serviceProductType: ServiceProductType;
  pickup: GeoPoint;
  dropoff?: GeoPoint | null;
  requestedAt?: string;
}

export const SERVICE_AREA_EVALUATION_DECISIONS = [
  "serviceable",
  "manual_review",
  "not_serviceable",
] as const;
export type ServiceAreaEvaluationDecision =
  (typeof SERVICE_AREA_EVALUATION_DECISIONS)[number];

export interface ServiceAreaStopEvaluation {
  kind: ServiceAreaEvaluationStopKind;
  location: GeoPoint;
  serviceAreaCodes: string[];
  policyCodes: string[];
  geometryVersionRefs: string[];
  decision: ServiceAreaEvaluationDecision;
  reasonCodes: string[];
  reasonMessages: string[];
}

export interface ServiceAreaEvaluationResult {
  decision: ServiceAreaEvaluationDecision;
  serviceProductType: ServiceProductType;
  evaluatedAt: string;
  stops: ServiceAreaStopEvaluation[];
  serviceAreaCodes: string[];
  geometryVersionRefs: string[];
  reasonCodes: string[];
  reasonMessages: string[];
}

export interface ServiceAreaDefinitionsResponse {
  serviceAreas: ServiceAreaBoundaryRecord[];
  stopPolicies: StopPolicyRecord[];
  generatedAt: string;
}

export type ServiceAreaGeoJsonGeometry = {
  type: "Polygon";
  coordinates: number[][][];
};

export type ServiceAreaGeoJsonFeatureProperties =
  | {
      recordKind: "service_area";
      serviceAreaId: string;
      areaCode: string;
      displayName: string;
      status: ServiceAreaRecordStatus;
      sourceGeometry: ServiceAreaGeometry;
      serviceProductTypes: ServiceProductType[];
      effectiveFrom: string;
      effectiveUntil: string | null;
      version: number;
      geometryVersionRef: string;
      metadata?: Record<string, unknown>;
    }
  | {
      recordKind: "stop_policy";
      stopPolicyId: string;
      policyCode: string;
      displayName: string;
      status: ServiceAreaRecordStatus;
      direction: StopPolicyDirection;
      effect: StopPolicyEffect;
      sourceGeometry: ServiceAreaGeometry;
      serviceAreaCodes: string[];
      serviceProductTypes: ServiceProductType[];
      reasonCode: string;
      reasonMessage: string;
      effectiveFrom: string;
      effectiveUntil: string | null;
      version: number;
      geometryVersionRef: string;
      metadata?: Record<string, unknown>;
    };

export interface ServiceAreaGeoJsonFeature {
  type: "Feature";
  id: string;
  geometry: ServiceAreaGeoJsonGeometry;
  properties: ServiceAreaGeoJsonFeatureProperties;
}

export interface ServiceAreaGeoJsonResponse {
  type: "FeatureCollection";
  features: ServiceAreaGeoJsonFeature[];
  generatedAt: string;
}

export interface CreateServiceAreaBoundaryCommand {
  areaCode: string;
  displayName: string;
  geometry: ServiceAreaGeometry;
  serviceProductTypes: ServiceProductType[];
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  metadata?: Record<string, unknown>;
}

export interface UpdateServiceAreaBoundaryCommand {
  displayName?: string;
  geometry?: ServiceAreaGeometry;
  serviceProductTypes?: ServiceProductType[];
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  metadata?: Record<string, unknown>;
}

export interface PublishServiceAreaBoundaryCommand {
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  reason?: string | null;
}

export interface RetireServiceAreaBoundaryCommand {
  effectiveUntil?: string | null;
  reason?: string | null;
}

export interface CreateStopPolicyCommand {
  policyCode: string;
  displayName: string;
  direction: StopPolicyDirection;
  effect: StopPolicyEffect;
  geometry: ServiceAreaGeometry;
  serviceAreaCodes: string[];
  serviceProductTypes: ServiceProductType[];
  reasonCode: string;
  reasonMessage: string;
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  metadata?: Record<string, unknown>;
}

export interface UpdateStopPolicyCommand {
  displayName?: string;
  direction?: StopPolicyDirection;
  effect?: StopPolicyEffect;
  geometry?: ServiceAreaGeometry;
  serviceAreaCodes?: string[];
  serviceProductTypes?: ServiceProductType[];
  reasonCode?: string;
  reasonMessage?: string;
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  metadata?: Record<string, unknown>;
}

export interface PublishStopPolicyCommand {
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  reason?: string | null;
}

export interface RetireStopPolicyCommand {
  effectiveUntil?: string | null;
  reason?: string | null;
}

export interface ServiceAreaAdminMutationResponse {
  serviceArea?: ServiceAreaBoundaryRecord;
  stopPolicy?: StopPolicyRecord;
  auditId: string | null;
  generatedAt: string;
}

export const OWNED_ORDER_SPATIAL_AUDIT_REASONS = [
  "booking_creation",
  "booking_update",
  "legacy_backfill",
] as const;
export type OwnedOrderSpatialAuditReason =
  (typeof OWNED_ORDER_SPATIAL_AUDIT_REASONS)[number];

export const OWNED_ORDER_SPATIAL_AUDIT_DECISIONS = [
  "serviceable",
  "manual_review",
  "not_serviceable",
  "not_evaluated",
] as const;
export type OwnedOrderSpatialAuditDecision =
  (typeof OWNED_ORDER_SPATIAL_AUDIT_DECISIONS)[number];

export interface OwnedOrderSpatialAuditStopSnapshot {
  kind: ServiceAreaEvaluationStopKind;
  addressText: string;
  location: GeoPoint | null;
  coordinateProvenance: GeoCoordinateProvenance | null;
  provenanceComplete: boolean;
  missingItems: string[];
}

export interface OwnedOrderSpatialAuditEventRef {
  auditId: string;
  actionName: string;
  actorId: string | null;
  actorType: AuditLogRecord["actorType"];
  createdAt: string;
}

export interface OwnedOrderSpatialAuditSnapshot {
  snapshotId: string;
  snapshotVersion: 1;
  capturedAt: string;
  capturedReason: OwnedOrderSpatialAuditReason;
  /** Immutable prior route evidence, oldest first; absent on legacy records. */
  previousSnapshots?: OwnedOrderSpatialAuditSnapshot[];
  actorId: string | null;
  actorType: AuditLogRecord["actorType"];
  surface: GeoResolutionSurface;
  serviceProductType: ServiceProductType | null;
  decision: OwnedOrderSpatialAuditDecision;
  stops: OwnedOrderSpatialAuditStopSnapshot[];
  serviceAreaEvaluation: ServiceAreaEvaluationResult | null;
  serviceAreaCodes: string[];
  geometryVersionRefs: string[];
  reasonCodes: string[];
  reasonMessages: string[];
  missingItems: string[];
  auditEvents: OwnedOrderSpatialAuditEventRef[];
}

export const VEHICLE_LICENSE_TYPES = [
  "taxi",
  "multi_purpose_taxi",
  "rental_car",
  "business_vehicle",
  "airport_transfer_vehicle",
] as const;
export type VehicleLicenseType = (typeof VEHICLE_LICENSE_TYPES)[number];

/** Existing reg.vehicle_form_t values, per vehicle rather than license class. */
export type VehicleForm = "sedan" | "wagon" | "mpv" | "accessible" | "other";

export interface VehicleEligibilityMatrixRecord {
  capabilityId: string;
  licenseType: VehicleLicenseType;
  supportedProducts: ServiceProductType[];
  seatCount: number;
  luggageCapacity: number;
  airportPermit: boolean;
  businessDispatchEligible: boolean;
  taxiMeterRequired: boolean;
  fixedFareAllowed: boolean;
  // F3 eligibility-matrix cell richness.
  conditionallyAllowed: boolean;
  requiredDocuments: string[];
  trainingRequired: boolean;
  permitRequired: boolean;
  platformForwardingAllowed: boolean;
  active: boolean;
  effectiveFrom: string;
  effectiveUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VehicleServiceCapabilityRecord extends VehicleEligibilityMatrixRecord {
  vehicleId: string;
}

export interface UpdateVehicleEligibilityMatrixCommand {
  items: VehicleEligibilityMatrixRecord[];
}

export const PARTNER_ENTRY_AUTH_MODES = [
  "tenant_portal_bearer",
  "partner_api_key",
] as const;
export type PartnerEntryAuthMode = (typeof PARTNER_ENTRY_AUTH_MODES)[number];

export const PARTNER_ENTRY_STATUSES = [
  "active",
  "inactive",
  "revoked",
] as const;
export type PartnerEntryStatus = (typeof PARTNER_ENTRY_STATUSES)[number];

export const PARTNER_ELIGIBILITY_MODES = [
  "none",
  "bank_card_inline",
  "reference_required",
] as const;
export type PartnerEligibilityMode = (typeof PARTNER_ELIGIBILITY_MODES)[number];

export const PARTNER_ELIGIBILITY_STATUSES = [
  "eligible",
  "ineligible",
  "manual_review",
] as const;
export type PartnerEligibilityStatus =
  (typeof PARTNER_ELIGIBILITY_STATUSES)[number];

export const DRIVER_WORK_STATES = [
  "available",
  "reserved",
  "enroute",
  "arrived",
  "on_trip",
  "paused",
  "suspended",
  "incident_hold",
  "offline",
] as const;
export type DriverWorkState = (typeof DRIVER_WORK_STATES)[number];

export const SUPERVISOR_EXECUTION_MODES = [
  "discussion_planning",
  "supervisor_managed_execution",
] as const;
export type SupervisorExecutionMode =
  (typeof SUPERVISOR_EXECUTION_MODES)[number];

export interface ApiSuccessEnvelope<T> {
  data: T;
  meta: {
    requestId: string;
    timestamp: string;
    actionReceipt?: ActionReceipt;
  };
}

export interface ApiPageInfo {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export interface ApiListData<T> {
  items: T[];
  pageInfo: ApiPageInfo;
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    retryable: boolean;
    traceId: string;
  };
}

export interface DomainEventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  eventVersion: number;
  occurredAt: string;
  producer: string;
  tenantId: string | null;
  correlationId: string;
  causationId: string;
  subjectId: string;
  data: T;
}

export interface FoundationModuleStatus {
  name:
    | "identity"
    | "tenant-partner"
    | "regulatory-registry"
    | "product-rule"
    | "audit-notification";
  stage: "planned" | "scaffolded" | "in_progress" | "ready";
  notes: string[];
}

export interface Phase1FoundationManifest {
  phase: "phase1";
  executionMode: SupervisorExecutionMode;
  canonicalHardRules: string[];
  modules: FoundationModuleStatus[];
}

export interface IdentityContext {
  actorType:
    | "system"
    | "platform_admin"
    | "tenant_admin"
    | "ops_user"
    | "ops_observer"
    | "driver_user"
    | "partner_api_key"
    | "partner_user"
    | "referral_passenger"
    | "agency_user";
  actorId: string | null;
  realm:
    | "system"
    | "platform"
    | "tenant"
    | "ops"
    | "driver"
    | "partner"
    | "agency";
  authMode:
    | "bootstrap_headers"
    | "jwt_bearer"
    | "partner_api_key"
    | "referral_bearer";
  roleFamilies: Array<
    "platform" | "tenant" | "ops" | "driver" | "partner" | "agency"
  >;
  roles: string[];
  scopes: string[];
  tenantId: string | null;
  principalId?: string | null;
  membershipId?: string | null;
  sessionId?: string | null;
  tokenId?: string | null;
  tokenVersion?: number | null;
  authTime?: string | null;
  amr?: string[];
  authMethods?: string[];
  acr?: string | null;
  policyVersion?: string | null;
  issuer?: string | null;
  audience?: string[] | null;
  issuedAt?: string | null;
  expiresAt?: string | null;
  partnerId?: string | null;
  partnerProgramId?: string | null;
  partnerEntrySlug?: string | null;
  /** BUREAU-R13: the single regulatory agency an agency_user session is bound to. */
  agencyId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  supportedExecutionModes: SupervisorExecutionMode[];
}

export type AuthIngressPlane = "control_plane" | "business_plane";

export type AuthBearerHeader = "authorization" | "x-drts-authorization";

export type AuthPrimaryPath =
  | "service_bearer"
  | "control_plane_inner_bearer"
  | "tenant_bootstrap_bearer"
  | "partner_bootstrap_bearer"
  | "driver_device_bearer"
  | "agency_oidc_bearer";

export interface AuthRealmPathRecord {
  realm: IdentityContext["realm"];
  plane: AuthIngressPlane;
  primaryPath: AuthPrimaryPath;
  bearerHeader: AuthBearerHeader;
  defaultIapProtected: boolean;
  tokenIssuancePath: string | null;
  refreshPath: string | null;
  productionNotes: string;
}

export interface CreateTenantBootstrapSessionCommand {
  email: string;
  tenantId?: string;
}

export interface TenantPortalProfile {
  id: string;
  tenantId: string;
  fullName: string;
  email: string;
  roleCode: string;
}

export interface TenantBootstrapSession {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: string;
  profile: TenantPortalProfile;
  identity: IdentityContext;
}

export interface CreatePartnerBootstrapSessionCommand {
  entrySlug: string;
  apiKey: string;
}

export interface PartnerBootstrapSession {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: string;
  partnerEntry: PartnerChannelEntryRecord;
  identity: IdentityContext;
}

export type RegisterDriverDeviceCommand = {
  deviceId: string;
  deviceLabel?: string | null;
} & (
  | {
      registrationCode: string;
      registrationContact: string;
      activationToken?: never;
    }
  | {
      activationToken: string;
      registrationCode?: never;
      registrationContact?: never;
    }
);

export interface RefreshDriverDeviceSessionCommand {
  refreshToken: string;
  deviceId: string;
}

export interface RevokeDriverDeviceBindingCommand {
  bindingId?: string;
  deviceId: string;
}

export interface DriverDeviceProvisioningSession {
  accessToken: string;
  refreshToken: string;
  tokenType: "Bearer";
  expiresIn: string;
  refreshExpiresIn: string;
  driverId: string;
  deviceId: string;
  bindingId: string;
  issuedAt: string;
  identity: IdentityContext;
}

export interface DriverDeviceBindingSummary {
  bindingId: string;
  deviceId: string;
  deviceLabel: string | null;
  status: "active" | "revoked";
  issuedAt: string;
  refreshedAt: string;
  revokedAt: string | null;
}

export interface DriverDeviceInvitationRecord {
  invitationId: string;
  driverId: string;
  registrationCodeHash: string;
  onboardingContactHash?: string;
  activationTokenHash?: string;
  failedCodeAttempts?: number;
  status: "pending" | "used" | "expired" | "revoked";
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
  boundBindingId?: string | null;
}

export interface DriverRefreshFamilyRecord {
  familyId: string;
  bindingId: string;
  driverId: string;
  currentTokenHash: string;
  previousTokenHashes: string[];
  rotationCounter: number;
  status: "active" | "revoked" | "compromised" | "expired";
  expiresAt: string;
  revokedAt: string | null;
  compromisedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DriverDeviceBindingRecord {
  bindingId: string;
  driverId: string;
  deviceId: string;
  deviceLabel: string | null;
  status: "active" | "revoked";
  issuedAt: string;
  refreshedAt: string;
  revokedAt: string | null;
  reboundFromBindingId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IssueDriverDeviceInvitationCommand {
  driverId: string;
  expiresInHours?: number;
}

export interface RevokeDriverDeviceInvitationCommand {
  activationToken: string;
}

export interface TenantPartnerSummary {
  supportedRoots: Array<"tenant" | "partner" | "site" | "call_point">;
  sourceOfTruth: "tenant_partner_service" | "foundation_bootstrap_placeholder";
  notes: string[];
}

export interface PartnerRecordAuditMetadata {
  source: string | null;
  requestId: string | null;
  createdBy: string | null;
  updatedBy: string | null;
}

export interface PartnerEntryBrandingMetadata {
  displayName: string;
  themeAccent: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
}

export const PARTNER_ELIGIBILITY_ADAPTER_KINDS = [
  "none",
  "issuer_card_lookup",
  "issuer_reference_lookup",
] as const;
export type PartnerEligibilityAdapterKind =
  (typeof PARTNER_ELIGIBILITY_ADAPTER_KINDS)[number];

export const PARTNER_ELIGIBILITY_DECISION_SOURCES = [
  "not_required",
  "issuer_realtime",
  "issuer_reference_lookup",
  "manual_fallback",
  "ops_manual_review",
] as const;
export type PartnerEligibilityDecisionSource =
  (typeof PARTNER_ELIGIBILITY_DECISION_SOURCES)[number];

export interface PartnerEligibilityRetryPolicyRecord {
  timeoutMs: number;
  maxAttempts: number;
  initialBackoffMs: number;
  backoffMultiplier: number;
  maxBackoffMs: number;
  retryableErrorCodes: string[];
}

export interface PartnerEligibilityManualFallbackPolicy {
  queue: "ops_console";
  requiredOnTimeout: boolean;
  requiredOnRetryExhausted: boolean;
  requiredOnAmbiguousResponse: boolean;
  requiredAuditFields: Array<"reasonCode" | "requestedBy" | "notes">;
}

export interface PartnerEligibilitySensitiveDataPolicy {
  referenceTokenStorage: "hash_only";
  rawTokenExposure: "never";
  benefitReferencePolicy: "canonical_internal_masked_exports";
  issuerAuthorizationReferencePolicy: "canonical_internal_masked_exports";
  auditExposure: "status_reason_only";
}

export interface PartnerEligibilityIntegrationContractRecord {
  contractId: string;
  adapterCode: string;
  adapterKind: PartnerEligibilityAdapterKind;
  adapterVersion: string;
  eligibilityMode: PartnerEligibilityMode;
  decisionTtlSeconds: number | null;
  retryPolicy: PartnerEligibilityRetryPolicyRecord | null;
  manualFallbackPolicy: PartnerEligibilityManualFallbackPolicy | null;
  sensitiveDataPolicy: PartnerEligibilitySensitiveDataPolicy | null;
  notes: string[];
}

export interface PartnerEligibilityAdapterAttemptRecord {
  attempt: number;
  adapterCode: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: PartnerEligibilityStatus | "error";
  reasonCode: string;
  retryable: boolean;
  timeoutTriggered: boolean;
  upstreamHttpStatus: number | null;
}

export interface PartnerEligibilityManualFallbackRecord {
  required: boolean;
  reasonCode: string | null;
  requestedAt: string | null;
  requestedBy: string | null;
  notes: string | null;
}

export const INTEGRATION_CREDENTIAL_STATUSES = [
  "active",
  "overlap_active",
  "revoked",
  "expired",
  "auto_revoked",
] as const;
export type IntegrationCredentialStatus =
  (typeof INTEGRATION_CREDENTIAL_STATUSES)[number];

export interface IntegrationCredentialSignals {
  approachingExpiry: boolean;
  dormant: boolean;
  expired: boolean;
  autoRevoked: boolean;
  evaluatedAt: string;
}

export interface PartnerIngressCredentialRecord {
  keyId: string;
  entrySlug: string;
  keyPrefix: string;
  maskedSuffix: string;
  source: "env_bootstrap" | "platform_admin" | "platform_issued";
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  realm?: "partner";
  resourceScope?: string | null;
  scopes?: string[] | undefined;
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedWorkload?: string | null;
  expiresAt?: string | null;
  status?: IntegrationCredentialStatus;
  overlapEndsAt?: string | null;
  autoRevokedAt?: string | null;
  rotatedFromKeyId?: string | null;
  supersededByKeyId?: string | null;
  revokedAt: string | null;
  issuedBy: string | null;
  revokedBy: string | null;
  rotationReason: string | null;
  revokeReason: string | null;
  signals?: IntegrationCredentialSignals | undefined;
}

export interface IssuePartnerIngressCredentialCommand {
  rotationReason?: string | null;
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  scopes?: string[] | undefined;
  expiresAt?: string | null;
  overlapDays?: number | null;
}

export interface RevokePartnerIngressCredentialCommand {
  revokeReason?: string | null;
}

export interface PartnerIngressCredentialIssued {
  credential: PartnerIngressCredentialRecord;
  plaintextKey: string;
  revokedCredentialId: string | null;
  overlapEndsAt?: string | null;
}

export interface PartnerChannelEntryRecord {
  partnerId: string;
  partnerCode: string;
  partnerType: PartnerType;
  programId: string;
  programCode: string | null;
  tenantId: string;
  bankCode: string | null;
  entrySlug: string;
  displayName: string;
  businessDispatchSubtype: BusinessDispatchSubtype;
  authMode: PartnerEntryAuthMode;
  eligibilityMode: PartnerEligibilityMode;
  entryHost: string | null;
  entryPath: string | null;
  themeAccent: string | null;
  brandingMetadata: PartnerEntryBrandingMetadata | null;
  eligibilityContract: PartnerEligibilityIntegrationContractRecord | null;
  status: PartnerEntryStatus;
  activeFlag: boolean;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  createdAt: string;
  updatedAt: string;
  auditMetadata: PartnerRecordAuditMetadata;
}

export interface CreatePartnerChannelEntryCommand {
  tenantId: string;
  /** Optional existing active Fleet master reference for fleet_partner entries. */
  fleetPartnerId?: string;
  partnerCode: string;
  partnerType: PartnerType;
  programId: string;
  programCode?: string | null;
  bankCode?: string | null;
  entrySlug: string;
  displayName: string;
  businessDispatchSubtype: BusinessDispatchSubtype;
  authMode: PartnerEntryAuthMode;
  eligibilityMode: PartnerEligibilityMode;
  entryHost?: string | null;
  entryPath?: string | null;
  themeAccent?: string | null;
  brandingMetadata?: Partial<PartnerEntryBrandingMetadata> | null;
  status?: PartnerEntryStatus;
  activeFlag?: boolean;
}

export interface UpdatePartnerChannelEntryCommand {
  tenantId?: string;
  partnerCode?: string;
  partnerType?: PartnerType;
  programId?: string;
  programCode?: string | null;
  bankCode?: string | null;
  displayName?: string;
  businessDispatchSubtype?: BusinessDispatchSubtype;
  authMode?: PartnerEntryAuthMode;
  eligibilityMode?: PartnerEligibilityMode;
  entryHost?: string | null;
  entryPath?: string | null;
  themeAccent?: string | null;
  brandingMetadata?: Partial<PartnerEntryBrandingMetadata> | null;
  status?: PartnerEntryStatus;
  activeFlag?: boolean;
}

export interface VerifyPartnerEligibilityCommand {
  entrySlug: string;
  referenceToken?: string;
  cardLast4?: string;
  cardholderName?: string;
  benefitReference?: string;
  flightNo?: string;
}

export interface PartnerEligibilityVerificationRecord {
  eligibilityVerificationId: string;
  tenantId: string;
  partnerId: string;
  partnerProgramId: string;
  partnerProgramCode: string | null;
  partnerEntrySlug: string;
  bankCode: string | null;
  cardProgramCode: string | null;
  businessDispatchSubtype: BusinessDispatchSubtype;
  verificationStatus: PartnerEligibilityStatus;
  decisionSource: PartnerEligibilityDecisionSource;
  verificationReasonCode: string;
  adapterCode: string | null;
  adapterVersion: string | null;
  contractSnapshot: PartnerEligibilityIntegrationContractRecord | null;
  attempts: PartnerEligibilityAdapterAttemptRecord[];
  manualFallback: PartnerEligibilityManualFallbackRecord;
  referenceTokenHash: string | null;
  benefitReference: string | null;
  issuerAuthorizationRef: string | null;
  requestMetadata: {
    cardLast4: string | null;
    cardholderName: string | null;
    flightNo: string | null;
    requestId: string | null;
  };
  verifiedAt: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  auditMetadata: PartnerRecordAuditMetadata;
}

export interface PartnerEligibilityReviewQueueItem {
  eligibilityVerificationId: string;
  partnerEntrySlug: string;
  verificationStatus: PartnerEligibilityStatus;
  verificationReasonCode: string;
  decisionSource: PartnerEligibilityDecisionSource;
  attemptCount: number;
  latestAttemptStatus: string | null;
  latestAttemptReasonCode: string | null;
  manualFallback: PartnerEligibilityManualFallbackRecord;
  requestHints: {
    cardLast4: string | null;
    flightNo: string | null;
  };
  verifiedAt: string;
  createdAt: string;
  updatedAt: string;
}

export type PartnerEligibilityReviewDecision = "approve" | "deny";

export interface ResolvePartnerEligibilityReviewCommand {
  eligibilityVerificationId: string;
  decision: PartnerEligibilityReviewDecision;
  reasonCode: string;
  notes: string | null;
}

export interface PartnerEligibilityReviewResolution {
  eligibilityVerificationId: string;
  previousStatus: PartnerEligibilityStatus;
  resolvedStatus: PartnerEligibilityStatus;
  decision: PartnerEligibilityReviewDecision;
  reasonCode: string;
  notes: string | null;
  resolvedAt: string;
  resolvedBy: string;
}

export interface RegulatoryRegistrySummary {
  entities: Array<
    | "vehicle"
    | "vehicle_reg_profile"
    | "driver"
    | "driver_reg_profile"
    | "qualification_profile"
  >;
  bootstrapSources: string[];
  notes: string[];
}

export interface ProductRuleCatalog {
  phase1ServiceBuckets: Phase1ServiceBucket[];
  futureServiceBuckets: FutureServiceBucket[];
  dispatchSemantics: DispatchSemantics[];
  businessDispatchSubtypes: BusinessDispatchSubtype[];
  orderDomains: OrderDomain[];
  pricingAuthority: {
    canonicalQuotedFareSource: QuotedFareSource;
    canonicalPricingRuleVersion: string;
    tenantCanSetQuotedFare: false;
    partnerCanSetQuotedFare: false;
    manualOverrideActorTypes: Array<"platform_admin" | "ops_user">;
    manualOverrideRequiredFields: Array<"actor" | "reason" | "traceId">;
  };
}

export interface AuditLogRecord {
  auditId: string;
  actorId: string | null;
  actorType:
    | "system"
    | "platform_admin"
    | "tenant_admin"
    | "ops_user"
    | "ops_observer"
    | "partner_api_key"
    | "partner_user"
    | "referral_passenger"
    | "first_party_passenger"
    | "agency_user";
  tenantId: string | null;
  moduleName: string;
  actionName: string;
  resourceType: string;
  resourceId: string | null;
  oldValuesSummary?: Record<string, unknown>;
  newValuesSummary?: Record<string, unknown>;
  requestId: string;
  createdAt: string;
}

export const SECURITY_EVENT_FAMILIES = [
  "auth",
  "session",
  "account",
  "role",
  "invitation",
  "device",
  "credential",
  "policy",
  "break_glass",
] as const;
export type SecurityEventFamily = (typeof SECURITY_EVENT_FAMILIES)[number];

export const SECURITY_EVENT_OUTCOMES = [
  "success",
  "failure",
  "denied",
  "revoked",
  "expired",
] as const;
export type SecurityEventOutcome = (typeof SECURITY_EVENT_OUTCOMES)[number];

export const SECURITY_EVENT_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const;
export type SecurityEventSeverity = (typeof SECURITY_EVENT_SEVERITIES)[number];

export interface SecurityEventRecord {
  eventId: string;
  occurredAt: string;
  eventType: string;
  eventFamily: SecurityEventFamily;
  outcome: SecurityEventOutcome;
  severity: SecurityEventSeverity;
  actorId: string | null;
  actorType: IdentityContext["actorType"];
  subjectIdHash: string | null;
  realm: IdentityContext["realm"];
  tenantId: string | null;
  partnerId: string | null;
  targetType: string | null;
  targetId: string | null;
  sessionId: string | null;
  tokenIdHash: string | null;
  authMethods: string[];
  sourceIpPrefix: string | null;
  userAgentHash: string | null;
  requestId: string | null;
  traceId: string | null;
  reasonCode: string | null;
  approvalId: string | null;
  policyVersion: string | null;
  beforeSummary: Record<string, unknown> | null;
  afterSummary: Record<string, unknown> | null;
  maskedContext: Record<string, unknown>;
}

export interface SecurityEventQuery {
  tenantId?: string | null;
  partnerId?: string | null;
  actorId?: string | null;
  eventFamily?: SecurityEventFamily | null;
  eventType?: string | null;
  outcome?: SecurityEventOutcome | null;
  limit?: number | null;
}

export interface SecurityEventMatrixEntry {
  eventType: string;
  eventFamily: SecurityEventFamily;
  description: string;
  privileged: boolean;
  tenantScoped: boolean;
  requiredOutcomes: SecurityEventOutcome[];
}

export const EVIDENCE_RETENTION_FAMILIES = [
  "call_recording",
  "report_artifact",
  "filing_package",
  "audit_log",
  "webhook_delivery",
  "eligibility_verification",
  "mail_delivery",
  "proof_bundle",
  "voice_booking_evidence",
  "voice_transcript",
  "voice_recording_audio",
  "voice_live_buffer",
  "voice_telemetry",
] as const;
export type EvidenceRetentionFamily =
  (typeof EVIDENCE_RETENTION_FAMILIES)[number];

export const EVIDENCE_ACCESS_ACTIONS = [
  "list",
  "read",
  "download",
  "export",
] as const;
export type EvidenceAccessAction = (typeof EVIDENCE_ACCESS_ACTIONS)[number];

export const EVIDENCE_ARCHIVE_TIERS = [
  "hot_only",
  "warm_archive",
  "cold_archive",
] as const;
export type EvidenceArchiveTier = (typeof EVIDENCE_ARCHIVE_TIERS)[number];

export interface EvidenceAccessRuleRecord {
  realms: IdentityContext["realm"][];
  actorTypes: IdentityContext["actorType"][];
  requiredScopes: string[];
  tenantScoped: boolean;
}

export interface EvidenceMaskingRuleRecord {
  surface: "api_view" | "download" | "audit_log" | "storage";
  rule: string;
}

export interface EvidenceDownloadControlRecord {
  mode: "none" | "signed_url";
  ttlMinutes: number | null;
  reissueRequired: boolean;
  requiresAuditOnIssue: boolean;
  notes: string[];
}

export interface EvidenceLegalHoldPolicyRecord {
  supported: boolean;
  placementActors: IdentityContext["actorType"][];
  releaseActors: IdentityContext["actorType"][];
  deletionSuppressed: boolean;
  notes: string[];
}

export interface EvidenceRetentionPolicyRecord {
  family: EvidenceRetentionFamily;
  authorityModule: string;
  description: string;
  hotRetentionDays: number;
  archiveAfterDays: number | null;
  archiveRetentionDays: number | null;
  archiveTier: EvidenceArchiveTier;
  accessRules: EvidenceAccessRuleRecord[];
  maskingRules: EvidenceMaskingRuleRecord[];
  downloadControl: EvidenceDownloadControlRecord | null;
  legalHold: EvidenceLegalHoldPolicyRecord;
  deletionException: string;
  auditAction: string;
  notes: string[];
}

export interface EvidenceGovernanceCatalog {
  version: string;
  generatedAt: string;
  policies: EvidenceRetentionPolicyRecord[];
  legalHoldWorkflow: string[];
}

export const EVIDENCE_LEGAL_HOLD_REASON_CODES = [
  "complaint_escalation",
  "regulatory_inquiry",
  "settlement_dispute",
  "internal_investigation",
] as const;
export type EvidenceLegalHoldReasonCode =
  (typeof EVIDENCE_LEGAL_HOLD_REASON_CODES)[number];

export const EVIDENCE_LEGAL_HOLD_STATUSES = ["active", "released"] as const;
export type EvidenceLegalHoldStatus =
  (typeof EVIDENCE_LEGAL_HOLD_STATUSES)[number];

export interface CreateEvidenceLegalHoldCommand {
  family: EvidenceRetentionFamily;
  subjectId: string;
  caseNumber: string;
  reasonCode: EvidenceLegalHoldReasonCode;
  reasonNote?: string | null;
  tenantId?: string | null;
  manifestHash?: string | null;
}

export interface ReleaseEvidenceLegalHoldCommand {
  releaseReason: string;
}

export interface EvidenceLegalHoldRecord {
  holdId: string;
  family: EvidenceRetentionFamily;
  subjectId: string;
  caseNumber: string;
  reasonCode: EvidenceLegalHoldReasonCode;
  reasonNote: string | null;
  tenantId: string | null;
  manifestHash: string | null;
  status: EvidenceLegalHoldStatus;
  placedByActorId: string;
  placedByActorType: IdentityContext["actorType"];
  placedAt: string;
  releasedByActorId: string | null;
  releasedByActorType: IdentityContext["actorType"] | null;
  releasedAt: string | null;
  releaseReason: string | null;
}

export const EVIDENCE_DELETION_EXCEPTION_REASON_CODES = [
  "filing_reference",
  "complaint_reference",
  "settlement_dispute",
  "regulatory_request",
  "webhook_disablement",
  "eligibility_dispute",
  "manual_preservation",
] as const;
export type EvidenceDeletionExceptionReasonCode =
  (typeof EVIDENCE_DELETION_EXCEPTION_REASON_CODES)[number];

export const EVIDENCE_DELETION_EXCEPTION_STATUSES = [
  "active",
  "resolved",
  "expired",
] as const;
export type EvidenceDeletionExceptionStatus =
  (typeof EVIDENCE_DELETION_EXCEPTION_STATUSES)[number];

export interface CreateEvidenceDeletionExceptionCommand {
  family: EvidenceRetentionFamily;
  subjectId: string;
  sourceResourceType: string;
  sourceResourceId: string;
  reviewerActorId: string;
  reviewerActorType?: IdentityContext["actorType"] | null;
  expiresAt: string;
  reasonCode: EvidenceDeletionExceptionReasonCode;
  reasonNote?: string | null;
  tenantId?: string | null;
  manifestHash?: string | null;
}

export interface ResolveEvidenceDeletionExceptionCommand {
  resolutionNote: string;
}

export interface EvidenceDeletionExceptionRecord {
  exceptionId: string;
  family: EvidenceRetentionFamily;
  subjectId: string;
  sourceResourceType: string;
  sourceResourceId: string;
  reviewerActorId: string;
  reviewerActorType: IdentityContext["actorType"] | null;
  expiresAt: string;
  reasonCode: EvidenceDeletionExceptionReasonCode;
  reasonNote: string | null;
  tenantId: string | null;
  manifestHash: string | null;
  status: EvidenceDeletionExceptionStatus;
  requestedByActorId: string;
  requestedByActorType: IdentityContext["actorType"];
  requestedAt: string;
  resolvedByActorId: string | null;
  resolvedByActorType: IdentityContext["actorType"] | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
}

export interface EvidenceSubjectGovernanceRecord {
  family: EvidenceRetentionFamily;
  subjectId: string;
  tenantId: string | null;
  manifestHash: string | null;
  activeLegalHolds: EvidenceLegalHoldRecord[];
  activeDeletionExceptions: EvidenceDeletionExceptionRecord[];
  deletionSuppressed: boolean;
}

export interface NotificationRecord {
  notificationId: string;
  tenantId: string | null;
  recipientUserId: string | null;
  channel: "ops_notice" | "tenant_sla" | "driver_task" | "tenant_approval";
  title: string;
  message: string;
  status: "unread" | "read";
  createdAt: string;
  readAt: string | null;
}

export interface MarkNotificationsReadCommand {
  notificationIds: string[];
}

export interface TenantNotificationSubscription {
  eventType: string;
  channel: "email" | "webhook" | "ops_console";
  enabled: boolean;
}

export interface UpdateTenantNotificationsCommand {
  subscriptions: TenantNotificationSubscription[];
}

export interface TenantNotificationPreferences {
  tenantId: string;
  subscriptions: TenantNotificationSubscription[];
  updatedAt: string;
  availableActions?: ResourceActionDescriptor[];
}

export interface WebhookRetryPolicyRecord {
  maxAttempts: number;
  initialBackoffSeconds: number;
  backoffMultiplier: number;
  maxBackoffSeconds: number;
  retryableStatusCodes: number[];
}

export const TENANT_WEBHOOK_DISABLE_REASONS = [
  "manual_disable",
  "delivery_failed",
] as const;
export type TenantWebhookDisableReason =
  (typeof TENANT_WEBHOOK_DISABLE_REASONS)[number];

export interface TenantWebhookSecretRotationRecord {
  secretVersion: number;
  rotatedAt: string;
  rotationReason: string | null;
  secretPreview: string;
  status?: IntegrationCredentialStatus;
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  lastUsedWorkload?: string | null;
  overlapEndsAt?: string | null;
  autoRevokedAt?: string | null;
  supersededByVersion?: number | null;
  revokedAt?: string | null;
  signals?: IntegrationCredentialSignals | undefined;
}

export interface TenantWebhookRuntimeMetadata {
  deliveryCount: number;
  failedDeliveryCount: number;
  lastAttemptAt: string | null;
  lastDeliveredAt: string | null;
  lastValidatedAt: string | null;
  nextAttemptAt: string | null;
  lastSignaturePreview: string | null;
  disabledAt: string | null;
  disableReason: TenantWebhookDisableReason | null;
  disableReasonNote?: string | null;
  retryPolicy: WebhookRetryPolicyRecord;
  secretRotation: {
    currentVersion: number;
    rotatedAt: string;
    rotationCount: number;
    history: TenantWebhookSecretRotationRecord[];
  };
}

export interface CreateTenantWebhookEndpointCommand {
  url: string;
  secret: string;
  events: string[];
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  expiresAt?: string | null;
}

export const TENANT_WEBHOOK_ENDPOINT_STATUSES = [
  "active",
  "test_pending",
  "disabled",
] as const;
export type TenantWebhookEndpointStatus =
  (typeof TENANT_WEBHOOK_ENDPOINT_STATUSES)[number];

export interface TenantWebhookEndpoint {
  webhookId: string;
  tenantId: string;
  url: string;
  events: string[];
  status: TenantWebhookEndpointStatus;
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  resourceScope?: string | null;
  secretVersion: number;
  secretPreview: string;
  secretExpiresAt?: string | null;
  secretLastUsedAt?: string | null;
  secretLastUsedWorkload?: string | null;
  credentialStatus?: IntegrationCredentialStatus;
  rotationOverlapEndsAt?: string | null;
  credentialSignals?: IntegrationCredentialSignals | undefined;
  createdAt: string;
  updatedAt: string;
  availableActions?: ResourceActionDescriptor[];
  retryPolicy?: WebhookRetryPolicyRecord;
  runtimeMetadata?: TenantWebhookRuntimeMetadata;
  secretHistory?: TenantWebhookSecretRotationRecord[];
}

export interface UpdateTenantWebhookEndpointCommand {
  url?: string;
  events?: string[];
  status?: TenantWebhookEndpointStatus;
  disableReason?: string;
}

export interface DeleteTenantWebhookEndpointCommand {
  reason: string;
}

export interface SendTestWebhookCommand {
  webhookId: string;
}

export interface WebhookDeliveryRecord {
  deliveryId: string;
  webhookId: string;
  tenantId: string;
  eventType: string;
  attempt: number;
  status: "queued" | "delivered" | "delivery_failed";
  httpStatus: number | null;
  signature: string;
  createdAt: string;
  availableActions?: ResourceActionDescriptor[];
}

export interface UpdateTenantSlaProfileCommand {
  waitThresholdMin?: number;
  arrivalThresholdMin?: number;
  completionThresholdMin?: number;
  reason?: string;
}

export interface RecalculateTenantSlaBookingsCommand {
  reason: string;
}

export interface TenantSlaProfile {
  tenantId: string;
  waitThresholdMin: number;
  arrivalThresholdMin: number;
  completionThresholdMin: number;
  updatedAt: string;
}

export interface TenantSlaProfileView {
  profile: TenantSlaProfile | null;
  emptyState: EmptyStateEnvelope | null;
  availableActions: ResourceActionDescriptor[];
  refreshTier: RefreshTier;
  refreshMetadata: UiRefreshMetadata;
  resourceLinks: CrossAppResourceLink[];
  updatedBy: string | null;
  lastRecalculationAt: string | null;
}

export const TENANT_PASSENGER_MASTER_ROLES = [
  "passenger",
  "employee",
  "cardholder",
  "vip",
] as const;
export type TenantPassengerMasterRole =
  (typeof TENANT_PASSENGER_MASTER_ROLES)[number];

export const TENANT_PASSENGER_QUALITY_ISSUES = [
  "missing_contact",
  "missing_employee_no",
  "duplicate_employee_no",
] as const;
export type TenantPassengerQualityIssue =
  (typeof TENANT_PASSENGER_QUALITY_ISSUES)[number];

export interface TenantPassengerRecord {
  passengerId: string;
  tenantId: string;
  fullName: string;
  employeeNo: string | null;
  departmentName: string | null;
  mobile: string | null;
  email: string | null;
  roles?: TenantPassengerMasterRole[];
  qualityIssues?: TenantPassengerQualityIssue[];
  activeFlag: boolean;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertTenantPassengerCommand {
  passengerId?: string;
  fullName: string;
  employeeNo?: string | null;
  departmentName?: string | null;
  mobile?: string | null;
  email?: string | null;
  roles?: TenantPassengerMasterRole[];
  activeFlag?: boolean;
  metadata?: Record<string, unknown>;
}

export const TENANT_ADDRESS_GEOCODE_SOURCES = [
  "none",
  "manual",
  "provider",
] as const;
export type TenantAddressGeocodeSource =
  (typeof TENANT_ADDRESS_GEOCODE_SOURCES)[number];

export const TENANT_ADDRESS_QUALITY_ISSUES = [
  "missing_geocode",
  "duplicate_normalized_address",
] as const;
export type TenantAddressQualityIssue =
  (typeof TENANT_ADDRESS_QUALITY_ISSUES)[number];

export interface TenantAddressRecord {
  addressId: string;
  tenantId: string;
  ownerPassengerId: string | null;
  addressName: string;
  addressText: string;
  normalizedAddressText?: string;
  maskedAddressText?: string;
  sensitiveFlag?: boolean;
  geocodeSource?: TenantAddressGeocodeSource;
  qualityIssues?: TenantAddressQualityIssue[];
  lat: number | null;
  lng: number | null;
  tags: string[];
  activeFlag: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertTenantAddressCommand {
  addressId?: string;
  ownerPassengerId?: string | null;
  addressName: string;
  addressText: string;
  sensitiveFlag?: boolean;
  geocodeSource?: TenantAddressGeocodeSource;
  lat?: number | null;
  lng?: number | null;
  tags?: string[];
  activeFlag?: boolean;
}

export interface TenantAddressExportViewRecord {
  addressId: string;
  tenantId: string;
  ownerPassengerId: string | null;
  addressName: string;
  maskedAddressText: string | null;
  sensitiveFlag: boolean;
  geocodeSource: TenantAddressGeocodeSource;
  qualityIssues: TenantAddressQualityIssue[];
  tags: string[];
  activeFlag: boolean;
  exportGeneratedAt: string;
}

export interface TenantCostCenterRecord {
  tenantId: string;
  code: string;
  name: string;
  description: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  activeFlag: boolean;
  disabledAt: string | null;
  disabledReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListTenantCostCentersQuery {
  activeOnly?: boolean;
  ownerUserId?: string;
  search?: string;
}

export interface UpsertTenantCostCenterCommand {
  code: string;
  name: string;
  description?: string | null;
  ownerUserId?: string | null;
  ownerName?: string | null;
  activeFlag?: boolean;
}

export interface DisableTenantCostCenterCommand {
  code: string;
  reason?: string | null;
}

export interface TenantCostCenterCoverageSample {
  rawCostCenter: string;
  occurrences: number;
  suggestion: string | null;
}

export interface TenantCostCenterCoverageReport {
  tenantId: string;
  generatedAt: string;
  totalBookings: number;
  resolvedCount: number;
  unresolvedCount: number;
  disabledHits: number;
  unresolvedSamples: TenantCostCenterCoverageSample[];
}

// --- Tenant Approval Rules ---
export const TENANT_PRINCIPAL_KINDS = [
  "tenant_user",
  "tenant_role",
  "cost_center_owner",
  "tenant_finance_admin",
  "tenant_admin",
  "user", // Added from brief
  "role", // Added from brief
] as const;
export type TenantPrincipalKind = (typeof TENANT_PRINCIPAL_KINDS)[number];

export interface TenantPrincipalRef {
  kind: TenantPrincipalKind | "user" | "role";
  userId?: string;
  roleCode?: string;
  costCenterCode?: string;
  displayName?: string | null;
}

export type TenantRuleApproverDescriptor = TenantPrincipalRef;

export interface TenantResolvedApproverRecord {
  descriptor: TenantRuleApproverDescriptor;
  principal: TenantPrincipalRef | null;
  displayName: string | null;
  status: "resolved" | "unresolved";
  reasonCode: string;
}

export const TENANT_APPROVAL_RULE_ACTIONS = [
  "allow",
  "warn",
  "flag_manual_review",
  "require_approval",
  "block",
] as const;
export type TenantApprovalRuleAction =
  (typeof TENANT_APPROVAL_RULE_ACTIONS)[number];

export const TENANT_APPROVAL_MODES = [
  "any_of",
  "all_of_parallel",
  "ordered_chain",
] as const;
export type TenantApprovalMode = (typeof TENANT_APPROVAL_MODES)[number];

export const TENANT_APPROVAL_RULE_CONDITION_FIELDS = [
  "booking.amount_minor",
  "booking.business_dispatch_subtype",
  "booking.vehicle_preference",
  "booking.direction",
  "booking.flight_no_present",
  "booking.reservation_window_start",
  "booking.passenger.role",
  "booking.passenger.id",
  "cost_center.code",
  "cost_center.monthly_quota_remaining_amount_minor",
  "cost_center.monthly_quota_remaining_percent",
  "tenant.monthly_quota_remaining_amount_minor",
  "tenant.monthly_quota_remaining_percent",
] as const;
export type TenantApprovalRuleConditionField =
  (typeof TENANT_APPROVAL_RULE_CONDITION_FIELDS)[number];

export const TENANT_APPROVAL_RULE_CONDITION_OPERATORS = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "exists",
  "equals",
  "not_equals",
  "greater_than",
  "greater_than_or_equal",
  "less_than",
  "less_than_or_equal",
] as const;
export type TenantApprovalRuleConditionOperator =
  (typeof TENANT_APPROVAL_RULE_CONDITION_OPERATORS)[number];

export interface TenantApprovalRuleCondition {
  field: TenantApprovalRuleConditionField;
  op?: TenantApprovalRuleConditionOperator;
  operator?: TenantApprovalRuleConditionOperator;
  value?: string | number | boolean | Array<string | number | boolean> | null;
  values?: Array<string | number | boolean>;
}

export type TenantApprovalFallbackPolicy =
  | "auto_reject"
  | "escalate_to_tenant_admin"
  | "manual_ops_review";

export interface TenantApprovalPlan {
  approvalMode: TenantApprovalMode;
  approvers: TenantPrincipalRef[];
  timeoutHours: number;
  fallbackPolicy: TenantApprovalFallbackPolicy;
  escalationTarget: TenantPrincipalRef | null;
}

export interface TenantApprovalWarning {
  source: "rule" | "quota";
  code: string;
  ruleId: string | null;
  message: string;
  messageCode?: string;
}

export interface TenantApprovalEvaluationInputSnapshot {
  costCenterCode: string | null;
  businessDispatchSubtype: string | null;
  reservationWindowStart: string | null;
  reservationWindowEnd?: string | null;
  passengerId: string | null;
  passengerRole: string | null;
  amountMinor: number | null;
  currency: string | null;
  vehiclePreference: string | null;
  direction?: string | null;
  flightNoPresent?: boolean | null;
  flightNo?: string | null;
  partnerEntrySlug?: string | null;
  eligibilityVerificationId?: string | null;
  signoffRequired?: boolean | null;
  expenseProofRequired?: boolean | null;
}

export interface TenantApprovalMatchedRuleResult {
  ruleId: string;
  ruleName: string;
  priority: number;
  action: TenantApprovalRuleAction;
  approvalMode: TenantApprovalMode | null;
  approvers: TenantPrincipalRef[];
  matchedConditions: TenantApprovalRuleCondition[];
  priorityAtEvaluation?: number;
  resolvedApprovers?: TenantResolvedApproverRecord[];
}

export interface TenantApprovalRuleRecord {
  ruleId: string;
  tenantId: string;
  ruleName?: string;
  name?: string;
  description?: string | null;
  priority: number;
  activeFlag: boolean;
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  conditions: TenantApprovalRuleCondition[];
  action: TenantApprovalRuleAction;
  approvalMode: TenantApprovalMode | null;
  approvers: TenantPrincipalRef[];
  timeoutHoursOverride?: number | null;
  fallbackPolicyOverride?: TenantApprovalFallbackPolicy | null;
  escalationTarget?: TenantPrincipalRef | null;
  disabledAt?: string | null;
  disabledReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListTenantApprovalRulesQuery {
  activeOnly?: boolean;
  search?: string;
  action?: TenantApprovalRuleAction;
}

export interface UpsertTenantApprovalRuleCommand {
  ruleId?: string;
  ruleName?: string;
  name?: string;
  description?: string | null;
  priority: number;
  activeFlag?: boolean;
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  conditions: TenantApprovalRuleCondition[];
  action: TenantApprovalRuleAction;
  approvalMode?: TenantApprovalMode | null;
  approvers?: TenantPrincipalRef[];
  timeoutHoursOverride?: number | null;
  fallbackPolicyOverride?: TenantApprovalFallbackPolicy | null;
  escalationTarget?: TenantPrincipalRef | null;
  disabledReason?: string | null;
}

export interface ReorderTenantApprovalRulesCommand {
  orderedRuleIds?: string[];
  ruleIds?: string[];
}

export interface EvaluateTenantApprovalRuleCommand {
  subject?: {
    subjectType: "booking";
    bookingId: string | null;
    draftId: string | null;
    operation: "create" | "update" | "cancel" | "dry_run";
  };
  inputSnapshot?: TenantApprovalEvaluationInputSnapshot;
  quotaImpacts?: TenantBookingQuotaImpactResult[];
  includeInactive?: boolean;
  sampleBooking?: Partial<{
    amountMinor: number | null;
    businessDispatchSubtype: string | null;
    vehiclePreference: string | null;
    direction: string | null;
    flightNoPresent: boolean | null;
    flightNo: string | null;
    reservationWindowStart: string | null;
    passengerRole: string | null;
    passengerId: string | null;
    costCenterCode: string | null;
    costCenterMonthlyQuotaRemainingAmountMinor: number | null;
    costCenterMonthlyQuotaRemainingPercent: number | null;
    tenantMonthlyQuotaRemainingAmountMinor: number | null;
    tenantMonthlyQuotaRemainingPercent: number | null;
  }>;
}

export interface TenantApprovalEvaluationResult {
  evaluationId?: string;
  tenantId?: string;
  evaluatedAt: string;
  subject?: {
    subjectType: "booking";
    bookingId: string | null;
    draftId: string | null;
    operation: "create" | "update" | "cancel" | "dry_run";
  };
  inputSnapshot?: TenantApprovalEvaluationInputSnapshot;
  matchedRules: TenantApprovalMatchedRuleResult[];
  quotaImpacts?: TenantBookingQuotaImpactResult[];
  outcome?: {
    decision: "allow" | "warn" | "require_approval" | "block" | "manual_review";
    approvalRequired: boolean;
    blocked: boolean;
    warnings: TenantApprovalWarning[];
    reasonCodes: string[];
  };
  approvalPlan?: TenantApprovalPlan | null;
  auditSummary?: {
    ruleVersionSnapshot: string;
    quotaSnapshotVersion: string | null;
    costCenterCode: string | null;
  };
  ruleSetVersion?: string;
  finalAction?: TenantApprovalRuleAction;
  hardBlockReasonCodes?: string[];
  warnings?: TenantApprovalWarning[];
}

export const TENANT_APPROVAL_RULE_PRIORITY_STEP = 10;

export type TenantBookingApprovalState =
  | "not_required"
  | "pending"
  | "approved"
  | "rejected"
  | "blocked"
  | "cancelled_by_re_evaluation";

export const TENANT_BOOKING_APPROVAL_REQUEST_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "cancelled_by_re_evaluation",
  "timeout_escalated",
] as const;
export type TenantBookingApprovalRequestStatus =
  (typeof TENANT_BOOKING_APPROVAL_REQUEST_STATUSES)[number];

export interface TenantBookingApprovalDecisionRecord {
  decisionId: string;
  approvalRequestId: string;
  actorUserId: string;
  actorRoleCode: string | null;
  decision: "approve" | "reject";
  reasonCode: string | null;
  reasonNote: string | null;
  decidedAt: string;
}

export interface TenantBookingApprovalRequestRecord {
  approvalRequestId: string;
  tenantId: string;
  bookingId: string;
  orderId: string;
  evaluationId: string;
  ruleIds: string[];
  status: TenantBookingApprovalRequestStatus;
  approvalMode: TenantApprovalMode;
  approvers: TenantPrincipalRef[];
  resolvedApproverUserIds: string[];
  previousApprovers: TenantPrincipalRef[];
  decisions: TenantBookingApprovalDecisionRecord[];
  evaluationSnapshot: TenantApprovalEvaluationResult;
  timeoutAt: string;
  escalatedAt: string | null;
  fallbackPolicy: TenantApprovalFallbackPolicy;
  escalationTarget: TenantPrincipalRef | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface OpsPendingApprovalRequestRecord extends TenantBookingApprovalRequestRecord {
  slaBreached: boolean;
  lastNudgedAt: string | null;
  lastNudgedByActorId: string | null;
  lastNudgedByActorType: IdentityContext["actorType"] | null;
  opsSlaAcknowledgedAt: string | null;
  opsSlaAcknowledgedByActorId: string | null;
  opsSlaAcknowledgedByActorType: IdentityContext["actorType"] | null;
  availableActions: ResourceActionDescriptor[];
}

export interface ListTenantBookingApprovalRequestsQuery {
  status?: TenantBookingApprovalRequestStatus;
  bookingId?: string;
}

export interface ListOpsPendingApprovalRequestsQuery {
  tenantId?: string;
  status?: TenantBookingApprovalRequestStatus;
  expiresBefore?: string;
}

export interface ApproveTenantBookingApprovalRequestCommand {
  reasonNote?: string | null;
}

export interface RejectTenantBookingApprovalRequestCommand {
  reasonCode: string;
  reasonNote?: string | null;
}

export interface EscalateTenantBookingApprovalRequestCommand {
  reasonNote?: string | null;
}

export interface NudgeOpsApprovalRequestCommand {
  reasonNote?: string | null;
}

export interface AcknowledgeOpsApprovalRequestBreachCommand {
  reasonNote?: string | null;
}

// --- Tenant Quotas ---
export type TenantQuotaPeriod = "monthly";
export type TenantQuotaEnforcementMode =
  | "warn_only"
  | "require_approval"
  | "hard_block";

export interface TenantQuotaLimit {
  bookingCountLimit: number | null;
  amountMinorLimit: number | null;
  currency: string;
  enforcementMode: TenantQuotaEnforcementMode;
}

export interface TenantQuotaUsage {
  pendingReservedBookingCount: number;
  confirmedBookingCount: number;
  pendingReservedAmountMinor: number;
  confirmedAmountMinor: number;
  bookingCountRemaining: number | null;
  amountMinorRemaining: number | null;
  remainingPercent: number | null;
}

export interface TenantQuotaLedgerEntry {
  ledgerEntryId: string;
  tenantId: string;
  costCenterCode: string | null;
  periodKey: string;
  dimension: "booking_count" | "amount_minor";
  amount: number;
  entryType: "reserve" | "release" | "consume" | "adjust";
  bookingId: string;
  evaluationId: string;
  createdAt: string;
}

export interface TenantBookingQuotaImpactResult {
  scope: "tenant" | "cost_center";
  costCenterCode: string | null;
  periodKey: string;
  dimension: "booking_count" | "amount_minor";
  remainingBefore: number | null;
  delta: number;
  remainingAfter: number | null;
  limitValue: number | null;
  remainingPercentAfter: number | null;
  enforcementMode: TenantQuotaEnforcementMode;
  triggered: "none" | "warn" | "approval" | "block";
}

export interface TenantQuotaPolicyRecord {
  tenantId: string;
  costCenterCode: string | null;
  period: TenantQuotaPeriod;
  limit: TenantQuotaLimit;
  inheritedFromTenant: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertTenantQuotaPolicyCommand {
  costCenterCode?: string | null;
  period: TenantQuotaPeriod;
  limit: TenantQuotaLimit;
}

export interface TenantQuotaSummary {
  tenantId: string;
  period: TenantQuotaPeriod;
  periodKey: string;
  limit: TenantQuotaLimit;
  usage: TenantQuotaUsage;
  refreshedAt: string;
}

export interface TenantProgramUsageRecord {
  programId: string;
  programCode: string;
  period: string;
  cardholdersServed: number;
  tripsConsumed: number;
  quotaTotal: number | null;
  quotaRemaining: number | null;
}

export interface TenantCostCenterQuotaSummary {
  tenantId: string;
  costCenterCode: string;
  period: TenantQuotaPeriod;
  periodKey: string;
  limit: TenantQuotaLimit;
  usage: TenantQuotaUsage;
  inheritedFromTenant: boolean;
  refreshedAt: string;
}

export interface TenantBookingQuotaImpactQuery {
  bookingId?: string | null;
  costCenterCode?: string | null;
  costCenter?: string | null;
  estimatedAmountMinor?: number | null;
  amountMinor?: number | null;
  currency?: string;
  reservationWindowStart: string;
  tripStartsAt?: string;
  businessDispatchSubtype?: string | null;
}

export interface TenantBookingQuotaImpactPreview {
  evaluationId: string;
  periodKey: string;
  impacts: TenantBookingQuotaImpactResult[];
  combinedTriggered: "none" | "warn" | "approval" | "block";
}

// --- Canonical Identity & Membership ---
export const CANONICAL_ACCOUNT_STATUSES = [
  "invited",
  "pending_verification",
  "active",
  "locked",
  "suspended",
  "disabled",
  "deletion_pending",
  "deleted",
  "migration_pending",
] as const;
export type CanonicalAccountStatus =
  (typeof CANONICAL_ACCOUNT_STATUSES)[number];

export const CANONICAL_PRINCIPAL_TYPES = [
  "human",
  "service",
  "device",
  "partner_machine",
] as const;
export type CanonicalPrincipalType = (typeof CANONICAL_PRINCIPAL_TYPES)[number];

export interface CanonicalIdentityPrincipalRecord {
  principalId: string;
  sourceRef: string | null;
  issuer: string;
  subject: string;
  principalType: CanonicalPrincipalType;
  email: string | null;
  emailVerified: boolean;
  displayName: string | null;
  status: CanonicalAccountStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CanonicalIdentityMembershipRecord {
  membershipId: string;
  sourceRef: string | null;
  principalId: string;
  realm: string;
  scopeRef: string;
  tenantId: string | null;
  partnerId: string | null;
  status: CanonicalAccountStatus;
  invitedByPrincipalId: string | null;
  invitationId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CanonicalIdentityRoleBindingRecord {
  roleBindingId: string;
  sourceRef: string | null;
  membershipId: string;
  roleCode: string;
  grantedByPrincipalId: string | null;
  approvalId: string | null;
  validFrom: string;
  validTo: string | null;
  createdAt: string;
  updatedAt: string;
}

export const CANONICAL_INVITATION_DELIVERY_STATUSES = [
  "pending_delivery",
  "delivered",
  "legacy_backfill",
  "delivery_failed",
] as const;
export type CanonicalInvitationDeliveryStatus =
  (typeof CANONICAL_INVITATION_DELIVERY_STATUSES)[number];

export interface CanonicalIdentityInvitationRecord {
  invitationId: string;
  sourceRef: string | null;
  membershipId: string;
  issuerPrincipalId: string | null;
  realm: string;
  scopeRef: string;
  tenantId: string | null;
  partnerId: string | null;
  email: string;
  roleCode: string;
  tokenHash: string;
  deliveryStatus: CanonicalInvitationDeliveryStatus;
  /** NotificationDeliveryService deliveryId for this invitation's email send, retrievable via the mail delivery readback endpoint. Null when delivery was never enqueued (e.g. no identity authority at issuance time). */
  deliveryId: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CanonicalTenantUserIdentitySnapshot {
  principal: CanonicalIdentityPrincipalRecord;
  membership: CanonicalIdentityMembershipRecord;
  roleBinding: CanonicalIdentityRoleBindingRecord;
  invitation: CanonicalIdentityInvitationRecord | null;
}

export function isCanonicalAccountActive(status: CanonicalAccountStatus) {
  return status === "active";
}

// --- Canonical Identity Sessions & Refresh Families ---
export const SESSION_STATUSES = [
  "active",
  "revoked",
  "expired",
  "compromised",
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const REFRESH_FAMILY_STATUSES = [
  "active",
  "revoked",
  "expired",
  "compromised",
] as const;
export type RefreshFamilyStatus = (typeof REFRESH_FAMILY_STATUSES)[number];

export interface CanonicalIdentitySessionRecord {
  sessionId: string;
  sourceRef: string | null;
  principalId: string;
  membershipId: string | null;
  realm: string;
  actorType?: IdentityContext["actorType"];
  actorId?: string | null;
  tenantId?: string | null;
  partnerId?: string | null;
  partnerProgramId?: string | null;
  partnerEntrySlug?: string | null;
  currentTokenId?: string | null;
  roles?: string[];
  scopes?: string[] | undefined;
  policyVersion?: string | null;
  acr?: string | null;
  audience?: string[] | null;
  issuer?: string | null;
  subject?: string | null;
  status: SessionStatus;
  authTime: string;
  authMethods: string[];
  tokenVersion: number;
  idleExpiresAt: string | null;
  absoluteExpiresAt: string;
  revokedAt: string | null;
  revokedByPrincipalId: string | null;
  revokeReason: string | null;
  deviceSummary: Record<string, unknown>;
  riskSummary: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CanonicalRefreshFamilyRecord {
  familyId: string;
  sourceRef: string | null;
  sessionId: string;
  currentTokenHash: string;
  counter: number;
  status: RefreshFamilyStatus;
  expiresAt: string;
  compromisedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConsumeAndRotateRefreshTokenCommand {
  familyId?: string;
  oldTokenRaw?: string;
  oldTokenHash?: string;
  newTokenRaw?: string;
  newTokenHash?: string;
  newSessionTokenId: string;
  newSessionTokenVersion: number;
  newExpiresAt: string;
  updatedAt?: string;
}

export interface ConsumeAndRotateRefreshTokenResult {
  success: boolean;
  session: CanonicalIdentitySessionRecord | null;
  family: CanonicalRefreshFamilyRecord | null;
  reason?:
    | "INVALID_TOKEN"
    | "EXPIRED"
    | "REVOKED"
    | "COMPROMISED"
    | "REUSE_DETECTED"
    | "CONCURRENCY_CONFLICT";
}

// --- Tenant User & Roles ---
export interface TenantSessionInventoryRecord {
  sessionId: string;
  tenantId: string;
  principalId: string;
  subject: string | null;
  authMethod: string;
  status: SessionStatus;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface RevokeTenantSessionCommand {
  reason?: string;
}

export type TenantUserRoleStatus = "invited" | "active" | "suspended";

export interface TenantUserRoleRecord {
  userId: string;
  tenantId: string;
  email: string;
  displayName: string;
  roleCode: string;
  status: TenantUserRoleStatus;
  approvalNotificationOptOut: boolean;
  invitedAt: string;
  updatedAt: string;
  subjectId?: string;
  subject?: string;
}

export interface CreateTenantUserCommand {
  email: string;
  displayName: string;
  roleCode: string;
}

/** Public invitation state. Secret material and token hashes never cross this boundary. */
export interface TenantInvitationView {
  invitationId: string;
  deliveryStatus: CanonicalInvitationDeliveryStatus;
  /** NotificationDeliveryService deliveryId for this invitation's email send; retrieve status and provider receipts via the mail delivery readback endpoint. Null when delivery was never enqueued. */
  deliveryId: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
}

/** Provider acknowledgement as exposed to secondary evidence views: response is masked beyond the transport-level credential redaction. */
export interface MailDeliveryProviderAcknowledgementView {
  provider: string;
  response: string;
  providerMessageId: string | null;
  acceptedAt: string;
}

export interface MailDeliveryAttemptView {
  attemptId: string;
  attemptNo: number;
  startedAt: string;
  finishedAt: string | null;
  outcome: "started" | "sent" | "failed" | "uncertain";
  errorCode: string | null;
  retryable: boolean;
  acknowledgement: MailDeliveryProviderAcknowledgementView | null;
}

/** Read-only delivery status/receipt view. Never carries message body, invitation tokens, or SMTP credentials. */
export interface MailDeliveryReceiptView {
  deliveryId: string;
  tenantId: string;
  status: "queued" | "sent" | "failed";
  queuedAt: string;
  sentAt: string | null;
  nextAttemptAt: string | null;
  attempts: MailDeliveryAttemptView[];
}

export interface AcceptTenantInvitationCommand {
  invitationToken: string;
}

export interface AcceptTenantInvitationResult {
  user: TenantUserRoleRecord;
  invitation: TenantInvitationView;
  accepted: true;
}

export interface UpdateTenantRoleCommand {
  roleCode: string;
  status?: TenantUserRoleStatus;
  approvalNotificationOptOut?: boolean;
}

export interface TenantRoleCatalogRecord {
  roleCode: string;
  displayName: string;
  description: string;
  assignable: boolean;
}

// --- Tenant API Keys ---
export interface TenantApiKeyRecord {
  apiKeyId: string;
  tenantId: string;
  keyName: string;
  keyPrefix: string;
  maskedSuffix: string;
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  realm?: "tenant";
  resourceScope?: string | null;
  scopes: string[];
  lastUsedAt: string | null;
  lastUsedWorkload?: string | null;
  expiresAt: string | null;
  status?: IntegrationCredentialStatus;
  overlapEndsAt?: string | null;
  autoRevokedAt?: string | null;
  rotatedFromApiKeyId?: string | null;
  supersededByApiKeyId?: string | null;
  revokedAt: string | null;
  revokeReason?: string | null;
  createdAt: string;
  signals?: IntegrationCredentialSignals | undefined;
}

export const TENANT_API_KEY_ALLOWED_SCOPES = [
  "audit:read",
  "reports:read",
  "reports:write",
  "tenant:read",
  "tenant:write",
  "tenant:billing:read",
  "tenant:billing:write",
  "tenant:sla:read",
  "tenant:sla:write",
  "tenant:webhooks:read",
  "tenant:webhooks:write",
] as const;

export interface TenantApiKeyGovernancePolicy {
  allowedScopes: string[];
  compatibilityAliases: Record<string, string>;
  defaultLifetimeDays: number;
  maxLifetimeDays: number;
  rotationOverlapDays: number;
  approachingExpiryThresholdDays: number;
  dormantUseThresholdDays: number;
  requireExpiry: boolean;
  breakGlassRequiresPlatformApproval: boolean;
  revokeEffect: "immediate";
}

export interface IssueTenantApiKeyCommand {
  keyName: string;
  scopes: string[];
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  expiresAt?: string | null;
}

export interface RotateTenantApiKeyCommand {
  keyName?: string;
  scopes?: string[] | undefined;
  ownerRef?: string | null;
  ownerName?: string | null;
  ownerType?: string | null;
  purpose?: string | null;
  expiresAt?: string | null;
  overlapDays?: number | null;
}

export interface TenantApiKeyIssued {
  apiKey: TenantApiKeyRecord;
  plaintextKey: string;
  revokedApiKeyId: string | null;
  overlapEndsAt?: string | null;
}

// --- Tenant Webhooks ---
export interface TenantWebhookGovernancePolicy {
  testEventType: string;
  autoDisableAfterConsecutiveFailures: number;
  rotationOverlapDays: number;
  approachingExpiryThresholdDays: number;
  dormantUseThresholdDays: number;
  revalidationRequiredOnCreate: boolean;
  revalidationRequiredOnEndpointMutation: boolean;
  revalidationRequiredOnSecretRotation: boolean;
  deliveryFailureNotificationChannel: NotificationRecord["channel"];
  retryPolicy: WebhookRetryPolicyRecord;
}

export interface TenantIntegrationGovernancePackage {
  tenantId: string;
  generatedAt: string;
  availableActions?: ResourceActionDescriptor[];
  apiKeyPolicy: TenantApiKeyGovernancePolicy;
  webhookPolicy: TenantWebhookGovernancePolicy;
  baselineWebhookEvents: string[];
  baselineNotificationSubscriptions: TenantNotificationSubscription[];
  onboardingChecklist: string[];
}

// --- Orders ---
export const OWNED_ORDER_SOURCES = [
  "app",
  "web",
  "phone",
  "portal",
  "api",
  "concierge",
] as const;
export type OwnedOrderSource = (typeof OWNED_ORDER_SOURCES)[number];

export const OWNED_ORDER_STATUSES = [
  "created",
  "recording_pending",
  "ready_for_dispatch",
  "preassigned",
  "assigned",
  "driver_accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
  "cancelled",
  "redispatch_required",
  "dispatch_failed",
  "dispatch_timeout",
  "no_supply",
  "delayed_queue",
  "exception_hold",
] as const;
export type OwnedOrderStatus = (typeof OWNED_ORDER_STATUSES)[number];

export const DISPATCH_JOB_STATUSES = [
  "matching",
  "reserved",
  "queued",
  "assigned",
  "failed",
  "timed_out",
  "no_supply",
  "redispatch_required",
  "closed",
] as const;
export type DispatchJobStatus = (typeof DISPATCH_JOB_STATUSES)[number];

export const DISPATCH_ASSIGNMENT_STATUSES = [
  "assigned",
  "accepted",
  "rejected",
  "cancelled",
  "completed",
] as const;
export type DispatchAssignmentStatus =
  (typeof DISPATCH_ASSIGNMENT_STATUSES)[number];

export const DRIVER_TASK_STATUSES = [
  "pending_acceptance",
  "accepted",
  "enroute_pickup",
  "arrived_pickup",
  "on_trip",
  "proof_pending",
  "completed",
  "rejected",
  "cancelled",
] as const;
export type DriverTaskStatus = (typeof DRIVER_TASK_STATUSES)[number];

/**
 * Which task status may follow which.
 *
 * `DRIVER_TASK_STATUSES` was a list of names, and whether the order they imply
 * was enforced depended on which function you landed in: `startDriverTask` and
 * `completeDriverTask` checked, while `acceptDriverTask`, `rejectDriverTask`,
 * `departDriverTask`, `arrivedPickup` and `markDriverTaskProofPending` did not.
 * So accepting a task whose order had already been cancelled succeeded, and set
 * the order back to `driver_accepted`.
 *
 * That needs no concurrency to happen -- a driver's phone coming back online
 * after a cancellation is enough. `Record` over the union means a status added
 * to the enum without deciding what may follow it fails to compile.
 */
export const DRIVER_TASK_TRANSITIONS: Record<
  DriverTaskStatus,
  readonly DriverTaskStatus[]
> = {
  pending_acceptance: ["accepted", "rejected", "cancelled"],
  // `arrived_pickup` directly, because a driver already standing at the pickup
  // point never departs for it. Both paths exist in the codebase and both
  // passed before anything was enforced, so which one was intended could not be
  // read off the code -- that ambiguity was part of what made the missing
  // guards invisible.
  accepted: ["enroute_pickup", "arrived_pickup", "cancelled"],
  enroute_pickup: ["arrived_pickup", "cancelled"],
  arrived_pickup: ["on_trip", "cancelled"],
  on_trip: ["proof_pending", "completed", "cancelled"],
  proof_pending: ["completed", "cancelled"],
  // Terminal. A completed trip that can be re-cancelled is a refund nobody
  // recorded, and a rejected task that can be accepted is a dispatch nobody
  // made.
  completed: [],
  rejected: [],
  cancelled: [],
};

export const BOOKING_TYPES = ["oneway", "roundtrip", "recurring"] as const;
export type BookingType = (typeof BOOKING_TYPES)[number];

export const BOOKING_STATUSES = ["active", "completed", "cancelled"] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const QUEUE_ENTRY_STATUSES = ["checked_in", "checked_out"] as const;
export type QueueEntryStatus = (typeof QUEUE_ENTRY_STATUSES)[number];

export const RESERVATION_HOLD_STATUSES = [
  "none",
  "requested",
  "released",
  "redispatch_queue",
  "exception_hold",
] as const;
export type ReservationHoldStatus = (typeof RESERVATION_HOLD_STATUSES)[number];

export const DISPATCH_QUEUE_FAMILIES = [
  "realtime_ready_queue",
  "reservation_confirmation_queue",
  "redispatch_priority_queue",
  "delayed_retry_queue",
  "exception_hold_queue",
  "recording_gate_queue",
  "manual_review_queue",
] as const;
export type DispatchQueueFamily = (typeof DISPATCH_QUEUE_FAMILIES)[number];

export const DISPATCH_QUEUE_ENTRY_REASONS = [
  "realtime_ready_for_dispatch",
  "reservation_confirmation_window_open",
  "redispatch_retry_required",
  "recording_missing_for_dispatch",
  "dispatch_manual_review_required",
  "dispatch_timeout_retry",
  "no_supply_delayed_retry",
  "no_supply_escalated_to_ops",
  "exception_hold_no_eligible_supply",
  "exception_hold_confirmation_window_expired",
  "exception_hold_driver_rejected_in_window",
  "exception_hold_manual_escalation",
] as const;
export type DispatchQueueEntryReason =
  (typeof DISPATCH_QUEUE_ENTRY_REASONS)[number];

// --- Queue-Entry Policy ---

export const QUEUE_ENTRY_POLICY_MAP: Record<
  DispatchSemantics,
  {
    allowsQueueEntry: boolean;
    requiresSiteCheckIn: boolean;
    requiresVehicleDispatchable: boolean;
  }
> = {
  realtime: {
    allowsQueueEntry: true,
    requiresSiteCheckIn: true,
    requiresVehicleDispatchable: true,
  },
  reservation: {
    allowsQueueEntry: false,
    requiresSiteCheckIn: false,
    requiresVehicleDispatchable: false,
  },
  queue: {
    allowsQueueEntry: true,
    requiresSiteCheckIn: true,
    requiresVehicleDispatchable: true,
  },
  forwarder_broadcast: {
    allowsQueueEntry: false,
    requiresSiteCheckIn: false,
    requiresVehicleDispatchable: false,
  },
} as const;

export const ORDER_SOURCE_DISPATCH_SEMANTICS_MAP: Record<
  OwnedOrderSource,
  DispatchSemantics
> = {
  app: "realtime",
  web: "realtime",
  phone: "realtime",
  portal: "reservation",
  api: "reservation",
  concierge: "realtime",
} as const;

// --- Reservation Hold State Transitions ---

export const RESERVATION_HOLD_VALID_TRANSITIONS: Record<
  ReservationHoldStatus,
  readonly ReservationHoldStatus[]
> = {
  none: ["requested"],
  requested: ["released", "redispatch_queue", "exception_hold"],
  // Assignment releases the hold before the driver answers. When that offer
  // is rejected or lapses and nobody else is eligible, the no-supply outcome
  // takes the hold back. Closed orders are refused before this table is read.
  released: ["redispatch_queue", "exception_hold"],
  redispatch_queue: ["requested", "released", "exception_hold"],
  exception_hold: ["requested", "released"],
} as const;

// --- Exception-Hold Reason Codes ---

export const EXCEPTION_HOLD_REASON_CODES = [
  "no_eligible_supply",
  "confirmation_window_expired",
  "driver_rejected_in_window",
  "manual_escalation",
] as const;
export type ExceptionHoldReasonCode =
  (typeof EXCEPTION_HOLD_REASON_CODES)[number];

export interface ExceptionHoldCriteria {
  isReservation: boolean;
  isWithinConfirmationWindow: boolean;
  hasEligibleSupply: boolean;
  reasonCode: ExceptionHoldReasonCode;
}

export interface ResolveExceptionHoldCommand {
  resolution: "release_to_dispatch" | "cancel_order";
  operatorId?: string;
  reason: string;
  traceId: string;
}

export const OVERRIDE_REQUEST_STATUSES = [
  "pending_approval",
  "approved",
  "rejected",
  "expired",
] as const;
export type OverrideRequestStatus = (typeof OVERRIDE_REQUEST_STATUSES)[number];

export interface RequestExceptionOverrideCommand {
  operatorId?: string;
  reason: string;
  overrideType: "release_to_dispatch" | "cancel_order";
  expiresInMinutes?: number;
}

export interface ApproveExceptionOverrideCommand {
  operatorId?: string;
  approvalNote: string;
}

export interface RejectExceptionOverrideCommand {
  operatorId?: string;
  rejectionReason: string;
}

export interface OverrideRequestRecord {
  overrideRequestId: string;
  orderId: string;
  overrideType: "release_to_dispatch" | "cancel_order";
  status: OverrideRequestStatus;
  requestedBy: {
    actorType: "platform_admin" | "ops_user";
    actorId: string;
  };
  reason: string;
  requestedAt: string;
  expiresAt: string;
  approval: {
    actorType: "platform_admin" | "ops_user";
    actorId: string;
    approvalNote: string;
    approvedAt: string;
  } | null;
  rejection: {
    actorType: "platform_admin" | "ops_user";
    actorId: string;
    rejectionReason: string;
    rejectedAt: string;
  } | null;
  expiredAt: string | null;
}

export interface AddressPayload {
  addressId?: string | null;
  addressName?: string | null;
  address: string;
  normalizedAddress?: string | null;
  maskedAddress?: string | null;
  sensitive?: boolean;
  lat?: number | null;
  lng?: number | null;
  placeId?: string | null;
  geocodeProvider?: string | null;
  geocodeConfidence?: GeoGeocodeConfidence | null;
  coordinateSource?: GeoCoordinateSource | null;
  coordinateAccuracyM?: number | null;
  providerCandidateId?: string | null;
  selectedByActorId?: string | null;
  selectedAt?: string | null;
  pinnedByActorId?: string | null;
  pinnedAt?: string | null;
  manualOverrideReason?: string | null;
  surface?: GeoResolutionSurface | null;
  coordinateProvenance?: GeoCoordinateProvenance | null;
}

export interface ResolvedAddressPayload extends AddressPayload {
  lat: number;
  lng: number;
  coordinateSource: GeoCoordinateSource;
  geocodeConfidence: GeoGeocodeConfidence;
  resolvedAt: string;
}

export interface PassengerProfile {
  passengerId?: string | null;
  name: string;
  phone: string;
  roles?: TenantPassengerMasterRole[];
}

export interface MoneyAmount {
  currency: string;
  amountMinor: number;
}

export interface EtaSnapshot {
  etaMinutes: number;
  calculatedAt: string;
  notifiedEtaMinutes?: number;
}

export interface DriverLocationHeartbeatCommand {
  driverId: string;
  lat: number;
  lng: number;
  accuracyM?: number;
  recordedAt?: string;
}

export interface DriverLocationSnapshot {
  driverId: string;
  lat: number;
  lng: number;
  accuracyM: number | null;
  recordedAt: string;
  updatedAt: string;
}

export interface DriverEtaResponse {
  driverId: string;
  etaMinutes: number;
  calculatedAt: string;
  driverLocation: DriverLocationSnapshot;
  destination: {
    lat: number;
    lng: number;
  };
}

export interface ServicePreferences {
  accessible: boolean;
  childSeat: boolean;
  luggageCount: number;
}

export interface CompletionExpenseItem {
  type: string;
  amountMinor: number;
  attachmentId: string;
}

export interface CompletionProofBundle {
  photos: string[];
  signatureId?: string | null;
  expenseItems?: CompletionExpenseItem[];
}

export const COMPLIANCE_GATE_TYPES = [
  "recording",
  "proof",
  "eligibility",
  "service_area",
  "address_capture",
] as const;
export type ComplianceGateType = (typeof COMPLIANCE_GATE_TYPES)[number];

export const COMPLIANCE_GATE_STATES = [
  "clear",
  "pending",
  "blocked",
  "review_required",
] as const;
export type ComplianceGateState = (typeof COMPLIANCE_GATE_STATES)[number];

export const COMPLIANCE_GATE_EVIDENCE_STATES = [
  "not_required",
  "missing",
  "submitted",
  "verified",
] as const;
export type ComplianceGateEvidenceState =
  (typeof COMPLIANCE_GATE_EVIDENCE_STATES)[number];

export const COMPLIANCE_IMPACT_STAGES = [
  "dispatch",
  "completion",
  "settlement",
] as const;
export type ComplianceImpactStage = (typeof COMPLIANCE_IMPACT_STAGES)[number];

export interface ComplianceStageImpact {
  stage: ComplianceImpactStage;
  effect: "clear" | "blocked" | "review_required";
  reason: string;
}

export interface ComplianceGateRecord {
  gateType: ComplianceGateType;
  title: string;
  state: ComplianceGateState;
  required: boolean;
  blocking: boolean;
  evidenceState: ComplianceGateEvidenceState;
  evidenceRefs: string[];
  missingItems: string[];
  nextAction: string;
  reviewerLabel: string | null;
  overrideAllowed: boolean;
  overrideActors: AuditLogRecord["actorType"][];
  impacts: ComplianceStageImpact[];
}

export interface CreateOwnedOrderCommand {
  pickup: AddressPayload;
  dropoff: AddressPayload;
  passenger: PassengerProfile;
  rideType?: "immediate";
  servicePreferences?: Partial<ServicePreferences>;
  paymentMethod?: "cash" | "card";
  idempotencyKey?: string;
  tenantId?: string;
}

export interface CallCenterMapFallbackReview {
  reasonCode: string;
  providerAvailable: boolean;
  providerDegraded: boolean;
  providerReasonCode?: string | null;
}

export interface CreateCallCenterOrderCommand {
  bookingRequirements?: BookingRequirements;
  callId: string;
  agentId: string;
  recordingId?: string | null;
  pickup: AddressPayload;
  dropoff: AddressPayload;
  passenger: PassengerProfile;
  notes?: string;
  mapFallbackReview?: CallCenterMapFallbackReview | null;
}

/** Partner intake facts retained with the original booking, not an external verification result. */
export type PartnerBookingDetails =
  | {
      subtype: "travel_agency_transfer";
      groupCode: string;
      groupSize: number;
      itineraryLink: string;
      rosterPassengers: string[];
      meetingPoint: string;
      /** Declared tour facts; optional for existing bookings. Not actual dispatch. */
      guideName?: string;
      guidePhone?: string;
      viaStops?: string[];
      /** Ordered places selected for this trip, separate from planned text. */
      routeStops?: AddressPayload[];
      signage?: string;
      planSourceKind?: "sim" | "operator_declared";
      planSourceId?: string;
      planSourceRevision?: string;
      planSourceLabel?: string;
      planGroupSize?: number;
      planLegId?: string;
      planLegLabel?: string;
      planPickupAddress?: string;
      planDropoffAddress?: string;
      planLegIndex?: number;
      planLegCount?: number;
      planBatchId?: string;
      planBatchLabel?: string;
      planWindowStart?: string;
      planWindowEnd?: string;
      planBatchIndex?: number;
      planBatchCount?: number;
      planVehicleId?: string;
      planVehicleLabel?: string;
      planVehicleSeats?: number;
      planVehicleCount?: number;
      planVehicleLabels?: string[];
      planFareBasis?: "included_in_tour";
    }
  | {
      subtype: "insurance_replacement_vehicle";
      claimNumber: string;
      policyNumber: string;
      claimReference: string;
      claimantName: string;
      replacementStart: string;
      replacementEnd: string;
      replacementVehicleClass: string;
      caseHandler: string;
    };

export interface CreateTenantBookingCommand {
  partnerBookingDetails?: PartnerBookingDetails;
  mapFallbackReview?: CallCenterMapFallbackReview | null;
  businessDispatchSubtype: BusinessDispatchSubtype;
  partnerEntrySlug?: string;
  eligibilityVerificationId?: string;
  idempotencyKey?: string;
  passengerId?: string;
  pickupAddressId?: string;
  dropoffAddressId?: string;
  pickup: AddressPayload;
  dropoff: AddressPayload;
  reservationWindowStart: string;
  reservationWindowEnd: string;
  passenger: PassengerProfile;
  bookedBy?: {
    name: string;
    email: string;
  };
  onsiteContact?: {
    name: string;
    phone: string;
  };
  /** Canonical tenant cost-center code from the tenant directory. */
  costCenter?: string;
  vehiclePreference?: string;
  signoffRequired?: boolean;
  benefitReference?: string;
  /** Required for airport creation or a material airport route update; optional for other products. */
  direction?: "pickup" | "dropoff";
  flightNo?: string;
  terminal?: string;
  luggageCount?: number;
  notes?: string;
  quotedFare?: MoneyAmount;
  quotedFareRuleVersion?: string;
  minPhotoCount?: number;
  expenseProofRequired?: boolean;
  passengerDisclosureAcknowledgement?: RecordPassengerAcknowledgementCommand;
}

export interface UpdateTenantBookingCommand {
  businessDispatchSubtype?: BusinessDispatchSubtype;
  passengerId?: string | null;
  pickupAddressId?: string | null;
  dropoffAddressId?: string | null;
  pickup?: AddressPayload;
  dropoff?: AddressPayload;
  reservationWindowStart?: string;
  reservationWindowEnd?: string;
  passenger?: PassengerProfile;
  bookedBy?: {
    name: string;
    email: string;
  };
  onsiteContact?: {
    name: string;
    phone: string;
  };
  /** Canonical tenant cost-center code from the tenant directory. */
  costCenter?: string | null;
  vehiclePreference?: string | null;
  signoffRequired?: boolean;
  benefitReference?: string | null;
  /** Required for airport creation or a material airport route update; optional for other products. */
  direction?: "pickup" | "dropoff";
  flightNo?: string | null;
  terminal?: string | null;
  luggageCount?: number | null;
  notes?: string | null;
  quotedFare?: MoneyAmount | null;
  quotedFareRuleVersion?: string | null;
  minPhotoCount?: number;
  expenseProofRequired?: boolean;
}

export type QuotedFareSource = "platform_pricing_rule" | "ops_manual_override";

export interface ManualFareOverrideRecord {
  actorType: "platform_admin" | "ops_user";
  actorId: string;
  reason: string;
  traceId: string;
  previousQuotedFare: MoneyAmount | null;
  previousQuotedFareSource: QuotedFareSource;
  overriddenAt: string;
}

export interface ExceptionHoldResolutionRecord {
  resolution: ResolveExceptionHoldCommand["resolution"];
  actorType: "platform_admin" | "ops_user";
  actorId: string;
  reason: string;
  traceId: string;
  resolvedAt: string;
  downstreamReviewerLabels: string[];
  downstreamStages: ComplianceImpactStage[];
}

export interface ExceptionHoldRecord {
  reasonCode: ExceptionHoldReasonCode;
  dispatchJobId: string | null;
  raisedAt: string;
  criteria: ExceptionHoldCriteria;
  overrideAllowed: boolean;
  overrideActors: ("platform_admin" | "ops_user")[];
  resolution: ExceptionHoldResolutionRecord | null;
  overrideRequest: OverrideRequestRecord | null;
}

export interface ApplyManualFareOverrideCommand {
  fare: MoneyAmount;
  reason: string;
  traceId: string;
  quotedFareRuleVersion?: string | null;
}

export interface DispatchOrderCommand {
  mode: "auto";
  idempotencyKey?: string;
}

export interface AssignDispatchCommand {
  dispatchJobId: string;
  vehicleId: string;
  driverId: string;
  sandboxDispatchSnapshot?: SandboxDispatchAssignmentSnapshot | null;
  idempotencyKey?: string;
}

export interface ReassignDispatchCommand {
  dispatchJobId: string;
  vehicleId: string;
  driverId: string;
  reasonCode: string;
  reasonNote?: string;
  idempotencyKey?: string;
}

export interface RedispatchOrderCommand {
  reasonCode: string;
  reasonNote?: string;
  operatorId?: string;
  escalationTarget?: "ops_supervisor" | "dispatch_manager" | null;
  // Optimistic-concurrency guard. When supplied, the redispatch is rejected if
  // the order has already advanced past this assignment version, so a stale
  // event cannot cancel an assignment the caller never saw. Omit to redispatch
  // unconditionally.
  expectedAssignmentVersion?: number | null;
  idempotencyKey?: string;
}

export interface CancelOwnedOrderCommand {
  reason?: string;
}

export interface QueueCheckInCommand {
  vehicleId: string;
  siteId: string;
  queueMode?: import("./phase1-p5-s3-multi-taxi").DispatchQueueMode;
}

export interface QueueCheckOutCommand {
  vehicleId: string;
  siteId: string;
  queueMode?: import("./phase1-p5-s3-multi-taxi").DispatchQueueMode;
}

export interface DriverAcceptTaskCommand {
  acceptedAt: string;
}

export interface DriverRejectTaskCommand {
  reasonCode: string;
  reasonNote?: string;
}

export interface DriverDepartTaskCommand {
  departedAt: string;
  /** Owned travel intermediate visit; absent retains the pickup-bound departure. */
  waypointSequence?: number;
  currentLocation?: {
    lat: number;
    lng: number;
  };
}

export interface DriverArrivedPickupCommand {
  arrivedAt: string;
  /** Owned travel intermediate/destination visit; absent retains pickup arrival. */
  waypointSequence?: number;
}

export interface DriverStartTaskCommand {
  startedAt: string;
}

/** Immutable self-declared profile-view facts, not verified/legal driver identity. */
export interface DriverDeclaredSurnameSnapshot {
  driverSurname: string;
  driverSurnameSource: "driver_profile_declared";
  /** Existing whole-profile revision time, not an invented surname-verification time. */
  driverSurnameProfileUpdatedAt: string;
}

/** Actual driver-reported NTD fare components, never reconstructed from a quote. */
export interface ActualTripFareBreakdown {
  startMinor: number;
  distanceMinor: number;
  delayMinor: number;
  nightMinor: number;
}

export interface DriverCompleteTaskCommand {
  completedAt: string;
  actualDistanceKm: number;
  actualDurationSec: number;
  fare?: MoneyAmount;
  /** Optional for legacy callers; all four actual components are required when supplied. */
  actualFareBreakdown?: ActualTripFareBreakdown;
  proof?: CompletionProofBundle;
}

export interface OwnedOrderRecord {
  partnerBookingDetails?: PartnerBookingDetails;
  serviceSelection?: PassengerServiceSelection;
  bookingRequirements?: BookingRequirements;
  bookingQualification?: BookingQualification;
  orderId: string;
  orderNo: string;
  orderSource: OwnedOrderSource;
  orderDomain: "owned";
  tenantId: string | null;
  partnerId: string | null;
  partnerProgramId: string | null;
  partnerEntrySlug: string | null;
  eligibilityVerificationId: string | null;
  issuerAuthorizationRef: string | null;
  passengerDisclosure: PassengerDisclosureRequirementSnapshot | null;
  serviceBucket: Phase1ServiceBucket;
  dispatchSemantics: DispatchSemantics;
  businessDispatchSubtype: BusinessDispatchSubtype | null;
  // Precise service-product code resolved once at booking intake and carried
  // (not re-derived) through dispatch → candidate → assignment → task →
  // settlement. Optional for legacy/in-flight orders persisted before this
  // field existed; consumers fall back to deriving it from the bucket/subtype.
  serviceProductCode?: ServiceProductType | null;
  runtimeProfileCode?: import("./phase1-p5-s3-multi-taxi").RuntimeProfileCode;
  acquisitionMode?: import("./phase1-p5-s3-multi-taxi").PassengerAcquisitionMode;
  timingMode?: import("./phase1-p5-s3-multi-taxi").RideTimingMode;
  operatingAuthorizationId?: string | null;
  queueMode?: import("./phase1-p5-s3-multi-taxi").DispatchQueueMode | null;
  paymentMethodTokenRef?: string | null;
  status: OwnedOrderStatus;
  pickup: AddressPayload;
  dropoff: AddressPayload;
  passenger: PassengerProfile;
  bookingId: string | null;
  bookingType: BookingType | null;
  etaSnapshot: EtaSnapshot | null;
  callId: string | null;
  // Present only for orders created through the unattended voice-booking
  // command path (SD §7.1/§7.2). Optional because it does not exist on
  // orders persisted before that path landed; `ops.phase1_owned_orders`
  // enforces `UNIQUE(voice_intent_id)` (non-null) on the DB side.
  voiceIntentId?: string | null;
  // Monotonic optimistic-concurrency version for the owned-order aggregate
  // (SD §7.5: "voice aggregate 以 DB row 與單調 aggregateVersion 為權威").
  // Absent on orders never written through a CAS-aware path; the DB column
  // (`ops.phase1_owned_orders.aggregate_version`, a generated column derived
  // from this same field) treats a missing value as version 1.
  aggregateVersion?: number;
  // Monotonic route version for an owned travel order with an active Driver
  // task, materialized and bumped only when an ordinary booking edit changes
  // route geometry on an assigned task (never on initial assignment, no-op,
  // failed, or retried edits). Absent on unedited, legacy, or non-dispatched
  // orders; mirrored atomically onto the paired Driver task's
  // `routeRevision`/`routeHistory` in the same durable transaction so Driver
  // task list/get and restricted order readback agree.
  routeRevision?: number;
  routeHistory?: WaypointRouteRevision[];
  recordingId: string | null;
  reservationWindowStart: string | null;
  reservationWindowEnd: string | null;
  recurrenceRule: string | null;
  modifiableUntil: string | null;
  cancelableUntil: string | null;
  bookedBy: {
    name: string;
    email: string;
  } | null;
  onsiteContact: {
    name: string;
    phone: string;
  } | null;
  costCenter: string | null;
  vehiclePreference: string | null;
  benefitReference: string | null;
  direction: "pickup" | "dropoff" | null;
  flightNo: string | null;
  terminal: string | null;
  luggageCount: number | null;
  notes: string | null;
  fixedPrice: boolean;
  quotedFare: MoneyAmount | null;
  quotedFareSource: QuotedFareSource | null;
  quotedFareRuleVersion: string | null;
  manualFareOverride: ManualFareOverrideRecord | null;
  exceptionHold: ExceptionHoldRecord | null;
  proofRequirements: {
    minPhotoCount: number;
    signoffRequired: boolean;
    expenseProofRequired: boolean;
  };
  approvalState: TenantBookingApprovalState;
  approvalRequestIds: string[];
  complianceGates?: ComplianceGateRecord[];
  complianceFlags: string[];
  spatialAudit?: OwnedOrderSpatialAuditSnapshot | null;
  mapFallbackReview?: CallCenterMapFallbackReview | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  reservationHoldStatus: ReservationHoldStatus;
  reservationHoldId: string | null;
  reservationHoldExpiresAt: string | null;
  queueFamily?: DispatchQueueFamily | null;
  queueEntryReason?: DispatchQueueEntryReason | null;
  dispatchAttemptCount: number;
  lastDispatchFailureReason: string | null;
  noSupplyEscalation: NoSupplyEscalationRecord | null;
  dispatchTimeout: DispatchTimeoutRecord | null;
  referralPassengerLifecycle?: {
    bookingIdempotencyKey?: string;
    bookingIntent?: import("./referral-channel").ReferralBookingIntent;
    quote?: import("./referral-channel").ReferralPassengerFareQuoteRecord;
    confirmedAt?: string;
    feeConfirmation?: import("./referral-channel").ReferralOrderFeeConfirmation;
    complaints?: import("./referral-channel").ReferralPassengerComplaintSubmission[];
    rating?: {
      orderId: string;
      score: 1 | 2 | 3 | 4 | 5;
      comment?: string;
      tags: string[];
      idempotencyKey?: string;
      submittedAt: string;
      policyVersion?: "legacy" | "referral_rating_v1";
      contactRequested?: boolean;
      complaintCaseNo?: string | null;
      createdTimelineId?: string | null;
    };
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface BookingRecord {
  partnerBookingDetails?: PartnerBookingDetails;
  bookingId: string;
  orderId: string;
  tenantId: string;
  partnerId: string | null;
  partnerProgramId: string | null;
  partnerEntrySlug: string | null;
  eligibilityVerificationId: string | null;
  issuerAuthorizationRef: string | null;
  passengerDisclosure: PassengerDisclosureRequirementSnapshot | null;
  status: BookingStatus;
  serviceBucket: "business_dispatch";
  businessDispatchSubtype: BusinessDispatchSubtype;
  bookingType: BookingType;
  reservationWindowStart: string;
  reservationWindowEnd: string;
  recurrenceRule: string | null;
  modifiableUntil: string | null;
  cancelableUntil: string | null;
  pickup: AddressPayload;
  dropoff: AddressPayload;
  passenger: PassengerProfile;
  bookedBy: {
    name: string;
    email: string;
  } | null;
  onsiteContact: {
    name: string;
    phone: string;
  } | null;
  costCenter: string | null;
  vehiclePreference: string | null;
  benefitReference: string | null;
  direction: "pickup" | "dropoff" | null;
  flightNo: string | null;
  terminal: string | null;
  luggageCount: number | null;
  notes: string | null;
  quotedFare: MoneyAmount | null;
  quotedFareSource: QuotedFareSource | null;
  quotedFareRuleVersion: string | null;
  manualFareOverride: ManualFareOverrideRecord | null;
  approvalState: TenantBookingApprovalState;
  approvalRequestIds: string[];
  complianceGates?: ComplianceGateRecord[];
  orderStatus: OwnedOrderStatus;
  createdAt: string;
  updatedAt: string;
}

export type TenantBookingDateField = "reservationStart" | "createdAt";
export const TENANT_BOOKING_DATE_FIELDS = [
  "reservationStart",
  "createdAt",
] as const;

export interface TenantBookingListQuery {
  q?: string;
  passenger?: string;
  passengerId?: string;
  status?: BookingStatus | BookingStatus[] | string;
  bookingStatus?: BookingStatus | BookingStatus[] | string;
  orderStatus?: OwnedOrderStatus | OwnedOrderStatus[] | string;
  fulfillmentStatus?: OwnedOrderStatus | OwnedOrderStatus[] | string;
  dateField?: TenantBookingDateField;
  dateFrom?: string;
  dateTo?: string;
  page?: number | string;
  pageSize?: number | string;
  serviceBucket?: string;
  subtype?: string;
}

export interface TenantBookingsPageRecord {
  items: BookingRecord[];
  pagination: ApiPageInfo;
  pageInfo?: ApiPageInfo;
}

export const DEFAULT_PRODUCT_TIMEZONE = "Asia/Taipei";

export interface CalendarDateRangeOptions {
  timeZone?: string;
}

/**
 * Checks whether an ISO 8601 string contains explicit timezone information
 * (e.g. trailing 'Z' or offset like '+08:00', '-05:00').
 */
export function isIso8601InstantWithTimezone(value: string): boolean {
  if (!value || typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  const isoWithTimezoneRegex =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
  if (!isoWithTimezoneRegex.test(trimmed)) {
    return false;
  }
  const date = new Date(trimmed);
  return !Number.isNaN(date.getTime());
}

/**
 * Converts a calendar date range (YYYY-MM-DD to YYYY-MM-DD inclusive) into
 * explicit ISO 8601 instants where dateFrom is start-of-day inclusive
 * and dateTo is next-day start-of-day exclusive in the selected timezone.
 */
export function convertCalendarRangeToInstantRange(
  dateFromDateOnly: string,
  dateToDateOnly: string,
  options?: CalendarDateRangeOptions,
): {
  dateFrom: string;
  dateTo: string;
  timeZone: string;
} {
  const timeZone = options?.timeZone || DEFAULT_PRODUCT_TIMEZONE;
  const fromTrimmed = dateFromDateOnly.trim();
  const toTrimmed = dateToDateOnly.trim();

  const dateOnlyRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateOnlyRegex.test(fromTrimmed)) {
    throw new Error(
      `Invalid dateFrom calendar date: expected YYYY-MM-DD, got ${dateFromDateOnly}`,
    );
  }
  if (!dateOnlyRegex.test(toTrimmed)) {
    throw new Error(
      `Invalid dateTo calendar date: expected YYYY-MM-DD, got ${dateToDateOnly}`,
    );
  }

  const parts = toTrimmed.split("-").map(Number);
  const toY = parts[0] ?? 1970;
  const toM = parts[1] ?? 1;
  const toD = parts[2] ?? 1;
  const nextDayDate = new Date(Date.UTC(toY, toM - 1, toD + 1));
  const nextY = nextDayDate.getUTCFullYear();
  const nextM = String(nextDayDate.getUTCMonth() + 1).padStart(2, "0");
  const nextD = String(nextDayDate.getUTCDate()).padStart(2, "0");
  const nextDateOnly = `${nextY}-${nextM}-${nextD}`;

  const getOffsetString = (dateStr: string, tz: string): string => {
    try {
      const probe = new Date(`${dateStr}T12:00:00Z`);
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        timeZoneName: "longOffset",
      });
      const parts = formatter.formatToParts(probe);
      const tzPart = parts.find((p) => p.type === "timeZoneName");
      if (tzPart) {
        const match = tzPart.value.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
        if (match) {
          const sign = match[1] ?? "+";
          const hours = (match[2] ?? "00").padStart(2, "0");
          const mins = match[3] ?? "00";
          return `${sign}${hours}:${mins}`;
        }
        if (tzPart.value === "GMT" || tzPart.value === "UTC") {
          return "Z";
        }
      }
    } catch {
      // fallback
    }
    return "+08:00";
  };

  const fromOffset = getOffsetString(fromTrimmed, timeZone);
  const toOffset = getOffsetString(nextDateOnly, timeZone);

  return {
    dateFrom: `${fromTrimmed}T00:00:00${fromOffset === "Z" ? "Z" : fromOffset}`,
    dateTo: `${nextDateOnly}T00:00:00${toOffset === "Z" ? "Z" : toOffset}`,
    timeZone,
  };
}

// NOTE(integration 20260605): be-tenbiz-001 originally re-declared
// `ServiceProductType = BusinessDispatchSubtype` as a stopgap because the
// canonical SVC contracts were not yet on dev. The canonical 7-value union
// (see SERVICE_PRODUCT_TYPES above, per SD §6.1) is now authoritative, so the
// duplicate alias is removed here.

export interface TenantCostCenterQuotaWarning {
  tenantId: string;
  costCenterCode: string;
  costCenterName: string | null;
  periodKey: string;
  remainingBookingCount: number | null;
  remainingAmountMinor: number | null;
  remainingPercent: number | null;
  enforcementMode: TenantQuotaEnforcementMode;
  warningLevel: "warning" | "critical";
}

export interface TenantBookingSummary {
  bookingId: string;
  orderId: string;
  serviceProduct: ServiceProductType;
  status: OwnedOrderStatus;
  reservationWindowStart: string | null;
  reservationWindowEnd: string | null;
  passengerName: string;
  pickupAddress: string;
  dropoffAddress: string;
  costCenterCode: string | null;
  tenantServiceProgramId: string | null;
}

export interface TenantDashboardSummary {
  tenantId: string;
  periodMonth: string;
  bookingCount: number;
  completedTripCount: number;
  cancelledTripCount: number;
  noShowTripCount: number;
  pendingApprovalCount: number;
  pendingExceptionCount: number;
  estimatedPayableAmountMinor: number;
  issuedInvoiceAmountMinor: number;
  unpaidInvoiceAmountMinor: number;
  costCenterWarnings: TenantCostCenterQuotaWarning[];
  upcomingBookings: TenantBookingSummary[];
}

export interface TenantOrderListQuery {
  from?: string;
  to?: string;
  serviceProduct?: ServiceProductType;
  status?: string;
  costCenterCode?: string;
  tenantServiceProgramId?: string;
  riderId?: string;
  sourcePlatform?: string;
  invoiceStatus?: string;
}

export interface DispatchCandidate {
  serviceSelection?: PassengerServiceSelection;
  bookingRequirements?: BookingRequirements;
  bookingQualification?: BookingQualification;
  vehicleId: string;
  driverId: string;
  operatingArea: string;
  serviceBuckets: Phase1ServiceBucket[];
  etaMinutes: number;
  currentLocation?: DriverLocationSnapshot | null;
  serviceProductContext?: DispatchCandidateServiceProductContext;
  eligibilityDecision?: EligibilityDecision;
  hardReasonCodes?: string[];
  softReasonCodes?: string[];
  missingRequirements?: string[];
  locationState?: DispatchCandidateLocationState;
}

export const DISPATCH_CANDIDATE_LOCATION_STATES = [
  "fresh",
  "stale",
  "low_accuracy",
  "missing",
] as const;
export type DispatchCandidateLocationState =
  (typeof DISPATCH_CANDIDATE_LOCATION_STATES)[number];

export interface DispatchCandidateServiceProductContext {
  serviceProductId: string;
  serviceProductCode: ServiceProductType;
  policyVersion: string;
  evaluatedAt: string;
}

export interface DispatchJobRecord {
  dispatchJobId: string;
  orderId: string;
  status: DispatchJobStatus;
  mode: "auto";
  latestEtaMinutes: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchAttemptRecord {
  attemptId: string;
  dispatchJobId: string;
  orderId: string;
  sequence: number;
  outcome:
    | "candidate_found"
    | "assigned"
    | "reassigned"
    | "rejected"
    | "timed_out"
    | "no_supply"
    | "failed";
  reasonCode: string | null;
  createdAt: string;
}

// --- Redispatch / Reassign Reason Codes ---

export const REDISPATCH_REASON_CODES = [
  "operator_redispatch",
  "driver_rejected",
  "dispatch_timeout",
  "no_supply_available",
  "vehicle_became_unavailable",
  "customer_request",
  "system_redispatch",
] as const;
export type RedispatchReasonCode = (typeof REDISPATCH_REASON_CODES)[number];

export const REASSIGN_REASON_CODES = [
  "operator_reassign",
  "driver_unavailable",
  "vehicle_swap",
  "customer_request",
  "load_balancing",
] as const;
export type ReassignReasonCode = (typeof REASSIGN_REASON_CODES)[number];

// --- No-Supply Escalation ---

export const NO_SUPPLY_ESCALATION_ACTIONS = [
  "retry_dispatch",
  "expand_search_radius",
  "escalate_to_ops",
  "move_to_delayed_queue",
  "cancel_with_notification",
] as const;
export type NoSupplyEscalationAction =
  (typeof NO_SUPPLY_ESCALATION_ACTIONS)[number];

export interface NoSupplyEscalationRecord {
  orderId: string;
  dispatchJobId: string;
  attemptCount: number;
  lastAttemptAt: string;
  escalationAction: NoSupplyEscalationAction;
  escalatedAt: string;
  resolvedAt: string | null;
}

// --- Dispatch Timeout ---

export interface DispatchTimeoutRecord {
  orderId: string;
  dispatchJobId: string;
  timeoutAt: string;
  timeoutReasonCode: "acceptance_timeout" | "matching_timeout";
  previousAssignmentId: string | null;
  escalationAction: NoSupplyEscalationAction;
}

export interface DispatchAssignmentRecord {
  serviceSelection?: PassengerServiceSelection;
  bookingRequirements?: BookingRequirements;
  bookingQualification?: BookingQualification;
  assignmentId: string;
  dispatchJobId: string;
  orderId: string;
  taskId: string;
  serviceProductCode?: ServiceProductType | null;
  vehicleId: string;
  driverId: string;
  assignmentType: "metered" | "fixed_price";
  status: DispatchAssignmentStatus;
  /** Autonomous round persisted before publication. Absent on manual/legacy offers. */
  assignmentVersion?: number;
  /** Persisted offer deadline; absent legacy offers require reconciliation. */
  acceptanceDeadline?: string | null;
  acceptedAt: string | null;
  rejectedAt: string | null;
  rejectReasonCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Immutable geometry for one same-task route revision; visits retain their original revision. */
export interface WaypointRouteRevision {
  revision: number;
  waypoints: Array<
    Pick<WaypointRecord, "sequence" | "label" | "address" | "lat" | "lng">
  >;
}

export interface WaypointRecord {
  routeRevision?: number;
  sequence: number;
  label: string;
  address: string;
  lat: number | null;
  lng: number | null;
  arrivedAt: string | null;
  departedAt: string | null;
}

export interface DriverTaskRecord extends Partial<DriverDeclaredSurnameSnapshot> {
  serviceSelection?: PassengerServiceSelection;
  bookingRequirements?: BookingRequirements;
  bookingQualification?: BookingQualification;
  taskId: string;
  orderId: string;
  dispatchJobId: string;
  assignmentId: string;
  serviceProductCode?: ServiceProductType | null;
  driverId: string;
  vehicleId: string;
  sourcePlatform: string | null;
  routeProvided: boolean;
  routeRevision?: number;
  routeHistory?: WaypointRouteRevision[];
  waypoints: WaypointRecord[];
  status: DriverTaskStatus;
  acceptedAt: string | null;
  departedAt: string | null;
  arrivedPickupAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  actualDistanceKm: number | null;
  actualDurationSec: number | null;
  fare: MoneyAmount | null;
  /** Immutable completion input; absence means actual components were not captured. */
  actualFareBreakdown?: ActualTripFareBreakdown;
  proof: CompletionProofBundle | null;
  complianceGates?: ComplianceGateRecord[];
  forwardedStatus?: string | null;
  availableActions?: ResourceActionDescriptor[];
  opsInstructions?: DriverOpsInstruction[];
  matchingSuppressions?: DriverMatchingSuppression[];
  actionReceipt?: ActionReceipt;
  refresh?: UiRefreshMetadata;
}

/** Normal partner read projection only; never persisted into the owned order. */
export interface PartnerOrderProgressRecord {
  orderId: string;
  orderStatus: OwnedOrderStatus;
  readAt: string;
  availability: "available" | "unavailable";
  reason: "source_unavailable" | "inconsistent_context" | null;
  currentTask: {
    taskId: string;
    assignmentId: string;
    dispatchJobId: string;
    driverId: string;
    vehicleId: string;
    status: DriverTaskStatus;
    acceptedAt: string | null;
    departedAt: string | null;
    arrivedPickupAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
  } | null;
  driver: {
    driverId: string;
    driverSurname: string | null;
    driverSurnameSource: "driver_profile_declared" | null;
    driverSurnameProfileUpdatedAt: string | null;
  } | null;
  vehicle: { vehicleId: string; plateNo: string | null } | null;
  location: {
    status:
      | "fresh"
      | "missing"
      | "stale"
      | "low_accuracy"
      | "context_mismatch"
      | "not_live"
      | "unavailable";
    position: { lat: number; lng: number } | null;
    recordedAt: string | null;
    updatedAt: string | null;
    accuracyM: number | null;
  };
}

/** Additive normal GET response; general order records and writers stay unchanged. */
export interface PartnerOrderReadRecord extends OwnedOrderRecord {
  progress: PartnerOrderProgressRecord;
  /** Effective airport cancellation window, including the creation grace period. */
  cancellationWindow?: import("./referral-channel").ReferralPassengerCancellationWindow;
}

/**
 * Read-only same-order completion and payment facts after normal partner ownership.
 * A quote, completion fare or payment-method label never proves capture.
 */
export interface PartnerOrderReceiptRecord {
  orderId: string;
  bookingId: string | null;
  orderNo: string;
  orderStatus: OwnedOrderRecord["status"];
  quotedFare: MoneyAmount | null;
  completion: {
    taskId: string;
    assignmentId: string;
    dispatchJobId: string;
    driverId: string;
    vehicleId: string;
    completedAt: string | null;
    actualFare: MoneyAmount | null;
    actualFareBreakdown: ActualTripFareBreakdown | null;
    actualDistanceKm: number | null;
    actualDurationSec: number | null;
  } | null;
  payment: {
    /** not_recorded means a successful ledger read returned no row. */
    availability: "available" | "not_recorded" | "unavailable";
    status: import("./phase1-p5-s3-multi-taxi").PassengerPaymentStatus | null;
    /** Exact ledger amount only. Missing/invalid amounts never use the quote/task. */
    amount: MoneyAmount | null;
  };
}

export type DriverTaskStreamEventType =
  | "task_assigned"
  | "task_updated"
  | "task_cancelled";

export interface DriverTaskStreamEventData {
  task: DriverTaskRecord;
}

export interface DriverTaskStreamEventEnvelope extends DomainEventEnvelope<DriverTaskStreamEventData> {
  eventType: DriverTaskStreamEventType;
}

export const DRIVER_TASK_VIEW_SOURCES = ["drts", ...PLATFORM_CODES] as const;
export type DriverTaskViewSource = (typeof DRIVER_TASK_VIEW_SOURCES)[number];

export const DRIVER_TASK_ACTIONS = [
  "accept",
  "reject",
  "depart",
  "arrived_pickup",
  "start",
  "complete",
] as const;
export type DriverTaskAction = (typeof DRIVER_TASK_ACTIONS)[number];

export const DRIVER_TASK_ACTION_STATES = [
  "action_required",
  "awaiting_platform",
  "in_progress",
  "blocked",
  "completed",
  "read_only",
] as const;
export type DriverTaskActionState = (typeof DRIVER_TASK_ACTION_STATES)[number];

export const DRIVER_TASK_AUTHORITY_MODES = [
  "drts",
  "external_platform",
] as const;
export type DriverTaskAuthorityMode =
  (typeof DRIVER_TASK_AUTHORITY_MODES)[number];

export type DriverTaskOrderSummary = Pick<
  OwnedOrderRecord,
  | "orderId"
  | "serviceBucket"
  | "serviceProductCode"
  | "businessDispatchSubtype"
  | "dispatchSemantics"
  | "fixedPrice"
  | "quotedFare"
  | "serviceSelection"
>;

export interface UnifiedDriverTaskView {
  serviceSelection?: PassengerServiceSelection;
  taskId: string;
  orderId: string;
  orderDomain: OrderDomain;
  sourcePlatform: DriverTaskViewSource;
  platformDisplayName: string;
  externalOrderId: string | null;
  nativeStatus: string | null;
  localStatus: DriverTaskStatus | ForwardedOrderStatus;
  driverActionState: DriverTaskActionState;
  allowedActions: DriverTaskAction[];
  routeLocked: boolean;
  fareAuthority: DriverTaskAuthorityMode;
  settlementAuthority: DriverTaskAuthorityMode;
  driverPayoutAuthority: DriverTaskAuthorityMode;
  requiresManualFallback: boolean;
  requiresReauth: boolean;
  syncIssueSummary: string | null;
  blockingReason: string | null;
  pickupSummary: string | null;
  dropoffSummary: string | null;
  /** Already batch-read display data; omitted by older task-view producers. */
  orderSummary?: DriverTaskOrderSummary | null;
  deadlineAt: string | null;
  offerEpoch?: number | null;
  updatedAt: string;
  availableActions?: ResourceActionDescriptor[];
  opsInstructions?: DriverOpsInstruction[];
  matchingSuppressions?: DriverMatchingSuppression[];
  refresh?: UiRefreshMetadata;
}

export interface DriverTaskListResponse {
  items: DriverTaskRecord[];
  refresh?: UiRefreshMetadata;
  opsInstructions?: DriverOpsInstruction[];
  matchingSuppressions?: DriverMatchingSuppression[];
}

export interface UnifiedDriverTaskListResponse {
  items: UnifiedDriverTaskView[];
  refresh?: UiRefreshMetadata;
  opsInstructions?: DriverOpsInstruction[];
  matchingSuppressions?: DriverMatchingSuppression[];
}

export type OpsDispatchStreamEventType =
  | "order_created"
  | "order_updated"
  | "dispatch_job_updated"
  | "driver_location_updated"
  | "supply_lifecycle_updated"
  | "incident_created"
  | "incident_updated";

export interface OpsDispatchOrderCreatedEventData {
  order: OwnedOrderRecord;
}

export interface OpsDispatchOrderUpdatedEventData {
  order: OwnedOrderRecord;
}

export interface OpsDispatchJobUpdatedEventData {
  orderId: string;
  dispatchJob: DispatchJobRecord;
}

export interface OpsDispatchDriverLocationUpdatedEventData {
  driverId: string;
  lat: number;
  lng: number;
  recordedAt: string;
}

export interface OpsDispatchSupplyLifecycleUpdatedEventData {
  vehicleId: string;
  dispatchableFlag: boolean;
  blockedReasons: SupplyDispatchBlockReason[];
  lifecycle: VehicleSupplyLifecycleRecord;
}

export interface OpsDispatchIncidentCreatedEventData {
  incident: IncidentRecord;
}

export interface OpsDispatchIncidentUpdatedEventData {
  incident: IncidentRecord;
}

export type OpsDispatchStreamEventData =
  | OpsDispatchOrderCreatedEventData
  | OpsDispatchOrderUpdatedEventData
  | OpsDispatchJobUpdatedEventData
  | OpsDispatchDriverLocationUpdatedEventData
  | OpsDispatchSupplyLifecycleUpdatedEventData
  | OpsDispatchIncidentCreatedEventData
  | OpsDispatchIncidentUpdatedEventData;

export interface OpsDispatchStreamEventEnvelope extends DomainEventEnvelope<OpsDispatchStreamEventData> {
  eventType: OpsDispatchStreamEventType;
}

export interface DispatchTraceLogRecord {
  traceId: string;
  orderId: string;
  eventType: string;
  message: string;
  createdAt: string;
  details?: Record<string, unknown>;
}

export interface QueueEntryRecord {
  queueEntryId: string;
  vehicleId: string;
  siteId: string;
  runtimeProfileCode?: import("./phase1-p5-s3-multi-taxi").RuntimeProfileCode;
  queueMode?: import("./phase1-p5-s3-multi-taxi").DispatchQueueMode;
  operatingAuthorizationId?: string | null;
  status: QueueEntryStatus;
  position: number;
  checkedInAt: string;
  checkedOutAt: string | null;
}

export const DISPATCH_QUEUE_ELIGIBILITY_DECISIONS = [
  "eligible",
  "denied",
] as const;
export type DispatchQueueEligibilityDecision =
  (typeof DISPATCH_QUEUE_ELIGIBILITY_DECISIONS)[number];

export const DISPATCH_QUEUE_ELIGIBILITY_REASON_CODES = [
  "QUEUE_CONTEXT_INCOMPLETE",
  "QUEUE_ELIGIBILITY_AUTHORITY_UNAVAILABLE",
  "MULTI_TAXI_AUTHORIZATION_REQUIRED",
  "MULTI_TAXI_QUEUE_MODE_FORBIDDEN",
  "QUEUE_MODE_NOT_ALLOWED",
  "VEHICLE_NOT_DISPATCHABLE",
  "VEHICLE_NOT_FOUND",
] as const;
export type DispatchQueueEligibilityReasonCode =
  (typeof DISPATCH_QUEUE_ELIGIBILITY_REASON_CODES)[number];

export interface DispatchQueueEligibilitySnapshot {
  decision: DispatchQueueEligibilityDecision;
  reasonCode: DispatchQueueEligibilityReasonCode | null;
  evaluatedAt: string;
}

export interface DispatchQueueEntryReadRecord extends Omit<
  QueueEntryRecord,
  "runtimeProfileCode" | "queueMode"
> {
  runtimeProfileCode:
    | import("./phase1-p5-s3-multi-taxi").RuntimeProfileCode
    | null;
  queueMode: import("./phase1-p5-s3-multi-taxi").DispatchQueueMode | null;
  driverId: string | null;
  driverName: string | null;
  vehiclePlateNo: string | null;
  serviceAreaCode: string | null;
  lastUpdatedAt: string;
  eligibility: DispatchQueueEligibilitySnapshot;
  availableActions: import("./ui-runtime").ResourceActionDescriptor[];
}

export type VehicleContractLifecycleStatus =
  | "missing"
  | "draft"
  | "active"
  | "expired"
  | "terminated";

export type InsurancePolicyLifecycleStatus =
  | "missing"
  | "pending"
  | "active"
  | "expired"
  | "cancelled";

export type DispatchExclusivityLifecycleStatus =
  | "missing"
  | "pending_review"
  | "active"
  | "expired"
  | "revoked"
  | "rejected";

export type SupplyDispatchBlockReason =
  | "manual_hold"
  | "contract_missing"
  | "contract_draft"
  | "contract_expired"
  | "contract_terminated"
  | "insurance_missing"
  | "insurance_pending"
  | "insurance_expired"
  | "insurance_cancelled"
  | "exclusivity_missing"
  | "exclusivity_pending_review"
  | "exclusivity_expired"
  | "exclusivity_revoked"
  | "exclusivity_rejected"
  | "exclusivity_operator_unbound"
  | "exclusivity_other_operator"
  | "offboarding_pending_debranding";

export type VehicleOffboardingStatus =
  | "none"
  | "scheduled"
  | "debranding_required"
  | "completed";

export type VehicleDebrandingStatus = "not_required" | "pending" | "completed";

export interface SupplyLifecycleTraceRecord {
  entityType:
    | "vehicle"
    | "contract"
    | "insurance_policy"
    | "exclusivity"
    | "offboarding";
  status: string;
  reasonCode: SupplyDispatchBlockReason | null;
  message: string;
  occurredAt: string;
  relatedEntityId: string | null;
}

export interface VehicleSupplyLifecycleRecord {
  contract: {
    contractId: string | null;
    lifecycleStatus: VehicleContractLifecycleStatus;
    startAt: string | null;
    endAt: string | null;
    updatedAt: string | null;
  };
  insurance: {
    policyId: string | null;
    lifecycleStatus: InsurancePolicyLifecycleStatus;
    startAt: string | null;
    endAt: string | null;
    updatedAt: string | null;
  };
  exclusivity: {
    lifecycleStatus: DispatchExclusivityLifecycleStatus;
    declarationStatus: "missing" | "submitted";
    declarationFileId: string | null;
    reviewStatus: "draft" | "pending" | "approved" | "rejected";
    operatorId?: string | null;
    providerName: string | null;
    effectiveStart: string | null;
    effectiveEnd: string | null;
    reviewedAt: string | null;
    updatedAt: string | null;
  };
  dispatch: {
    eligible: boolean;
    blockedReasons: SupplyDispatchBlockReason[];
    evaluatedAt: string;
  };
  offboarding: {
    status: VehicleOffboardingStatus;
    reason: string | null;
    requestedAt: string | null;
    effectiveAt: string | null;
    completedAt: string | null;
    requestedBy: string | null;
    debrandingRequired: boolean;
    debrandingStatus: VehicleDebrandingStatus;
    debrandingDueAt: string | null;
    debrandingCompletedAt: string | null;
    debrandingTicketId: string | null;
    notes: string | null;
  };
  lastTrace: SupplyLifecycleTraceRecord | null;
}

export interface VehicleRegistryRecord {
  vehicleId: string;
  plateNo: string;
  /**
   * When the vehicle entered the registry. `DriverRegistryRecord` has carried
   * this since it existed; the vehicle record did not, so nothing above the
   * database could say when a vehicle joined the fleet -- which is half of
   * PRD 9.10.1's 每月車輛增減月報. The removal half was already recorded, in
   * `supplyLifecycle.offboarding`.
   */
  createdAt: string;
  licenseType?: VehicleLicenseType | null;
  vehicleForm?: VehicleForm | null;
  operatingArea: string;
  supportedServiceBuckets: Phase1ServiceBucket[];
  dispatchableFlag: boolean;
  exclusivityApproved: boolean;
  insuranceStatus: "valid" | "expired";
  updatedAt: string;
  supplyLifecycle: VehicleSupplyLifecycleRecord;
}

export interface DriverRegistryRecord {
  driverId: string;
  name: string;
  supportedServiceBuckets: Phase1ServiceBucket[];
  workState: DriverWorkState;
  licensesValid: boolean;
  licenseExpiry?: string | null;
  professionalDriverLicenseExpiry?: string | null;
  taxiDriverRegistrationExpiry?: string | null;
  lifecycleStatus: DriverMasterLifecycleStatus;
  eligibilityBlockedReasons: DriverEligibilityBlockReason[];
  dispatchEligible: boolean;
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
  suspendedAt: string | null;
  retiredAt: string | null;
  profileUpdatedAt: string | null;
  deviceBindings: DriverDeviceBindingSummary[];
  matchingSuppression?: DriverMatchingSuppression | null;
  matchingSuppressions?: DriverMatchingSuppression[];
}

export interface UpdateVehicleComplianceCommand {
  dispatchableFlag?: boolean;
  exclusivityApproved?: boolean;
  insuranceStatus?: "valid" | "expired";
}

export interface UpdateDriverWorkStateCommand {
  workState: DriverWorkState;
}

export const DRIVER_MASTER_LIFECYCLE_STATUSES = [
  "draft",
  "active",
  "suspended",
  "retired",
] as const;
export type DriverMasterLifecycleStatus =
  (typeof DRIVER_MASTER_LIFECYCLE_STATUSES)[number];

export const DRIVER_ELIGIBILITY_BLOCK_REASONS = [
  "lifecycle_draft",
  "lifecycle_suspended",
  "lifecycle_retired",
  "licenses_invalid",
  "work_state_reserved",
  "work_state_enroute",
  "work_state_arrived",
  "work_state_on_trip",
  "work_state_paused",
  "work_state_suspended",
  "work_state_incident_hold",
  "incident_matching_suppression",
  "work_state_offline",
] as const;
export type DriverEligibilityBlockReason =
  (typeof DRIVER_ELIGIBILITY_BLOCK_REASONS)[number];

export interface CreateDriverMasterCommand {
  driverId?: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  photoUrl?: string | null;
  emergencyContact?: DriverProfileEmergencyContact | null;
  bankAccount?: DriverProfileBankAccount | null;
  supportedServiceBuckets?: Phase1ServiceBucket[];
  licensesValid?: boolean;
  licenseExpiry?: string | null;
  professionalDriverLicenseExpiry?: string | null;
  taxiDriverRegistrationExpiry?: string | null;
  lifecycleStatus?: DriverMasterLifecycleStatus;
}

/**
 * Which dispatch types a driver may be sent.
 *
 * `SD-DP-20260817-010` (PRD 11.4) settled that the platform decides this, not
 * the driver. `CreateDriverMasterCommand` could set it at registration and
 * nothing could change it afterwards, so a decision the platform owns was
 * fixed at the one moment the platform was least likely to know it.
 */
export interface UpdateDriverServiceBucketsCommand {
  supportedServiceBuckets: Phase1ServiceBucket[];
  reason?: string;
}

export interface UpdateDriverMasterLifecycleCommand {
  lifecycleStatus: DriverMasterLifecycleStatus;
  reason?: string | null;
  licenseExpiry?: string | null;
  professionalDriverLicenseExpiry?: string | null;
  taxiDriverRegistrationExpiry?: string | null;
}

export interface UpdateDriverLicensesCommand {
  licensesValid?: boolean;
  licenseExpiry?: string | null;
  professionalDriverLicenseExpiry?: string | null;
  taxiDriverRegistrationExpiry?: string | null;
  reason?: string | null;
}

export interface VehicleContractRecord {
  contractId: string;
  vehicleId: string;
  partnerId: string;
  partnerType: string;
  contractType: string;
  operatingAreaId: string | null;
  serviceScope: string;
  startAt: string;
  endAt: string;
  status: "draft" | "active" | "terminated";
  lifecycleStatus: VehicleContractLifecycleStatus;
  approvedBy: string | null;
  approvedAt: string | null;
  sourceSubmissionId?: string | null;
  supersededByContractId?: string | null;
  supersededAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateVehicleContractCommand {
  vehicleId: string;
  partnerId: string;
  partnerType: string;
  contractType: string;
  operatingAreaId?: string | null;
  serviceScope: string;
  startAt: string;
  endAt: string;
}

export interface ActivateVehicleContractCommand {
  approvedBy?: string | null;
  approvedAt?: string;
  startAt?: string;
  endAt?: string;
}

export interface InsurancePolicyRecord {
  policyId: string;
  vehicleId: string;
  policyNo: string;
  insuranceType: string;
  insurerName: string;
  coverageAmount: number;
  startAt: string;
  endAt: string;
  status: "pending" | "active" | "expired" | "cancelled";
  lifecycleStatus: InsurancePolicyLifecycleStatus;
  sourceSubmissionId?: string | null;
  supersededByPolicyId?: string | null;
  supersededAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateInsurancePolicyCommand {
  vehicleId: string;
  policyNo: string;
  insuranceType: string;
  insurerName: string;
  coverageAmount: number;
  startAt: string;
  endAt: string;
}

export interface ActivateInsurancePolicyCommand {
  activatedAt?: string;
  startAt?: string;
  endAt?: string;
}

export interface DispatchExclusivityRecord {
  vehicleId: string;
  declarationStatus: "missing" | "submitted";
  declarationFileId: string | null;
  reviewStatus: "draft" | "pending" | "approved" | "rejected";
  lifecycleStatus: DispatchExclusivityLifecycleStatus;
  reviewerId: string | null;
  reviewedAt: string | null;
  exclusiveOperatorId?: string | null;
  exclusiveProviderName: string | null;
  effectiveStart: string | null;
  effectiveEnd: string | null;
  terminationReason: string | null;
  updatedAt: string;
}

export interface SubmitExclusivityReviewCommand {
  declarationFileId?: string | null;
  exclusiveOperatorId?: string | null;
  exclusiveProviderName?: string | null;
  effectiveStart?: string | null;
  effectiveEnd?: string | null;
}

export interface ApproveExclusivityCommand {
  reviewerId?: string | null;
  reviewedAt?: string;
  exclusiveOperatorId?: string | null;
}

export interface RejectExclusivityCommand {
  reviewerId?: string | null;
  reviewedAt?: string;
  reason?: string | null;
}

export interface InitiateVehicleOffboardingCommand {
  reason: string;
  effectiveAt?: string | null;
  requestedBy?: string | null;
  debrandingRequired?: boolean;
  debrandingDueAt?: string | null;
  debrandingTicketId?: string | null;
  notes?: string | null;
}

export interface CompleteVehicleDebrandingCommand {
  completedAt?: string;
  debrandingTicketId?: string | null;
  notes?: string | null;
}

export type PublicInfoVersionStatus = "draft" | "published" | "retired";

export interface PublicInfoVersionRecord {
  versionId: string;
  title: string;
  callPhone: string | null;
  complaintPhone: string | null;
  callRateText: string | null;
  fareText: string | null;
  paymentMethodText: string | null;
  status: PublicInfoVersionStatus;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  publishedBy: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

// platform presence contracts
export * from "./platform-presence";
// platform earnings contracts
export * from "./platform-earnings";

export interface CreatePublicInfoVersionCommand {
  title: string;
  callPhone?: string | null;
  complaintPhone?: string | null;
  callRateText?: string | null;
  fareText?: string | null;
  paymentMethodText?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}

export interface PublishPublicInfoVersionCommand {
  publishedBy?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}

export interface RetirePublicInfoVersionCommand {
  retiredBy?: string | null;
  effectiveTo?: string | null;
}

export interface PlacardVersionRecord {
  placardVersionId: string;
  versionCode: string;
  publicInfoVersionId: string;
  templateName: string;
  artifactFileId: string | null;
  artifactManifestHash: string | null;
  artifactDownloadUrl: string | null;
  artifactExpiresAt: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  downloadMetadata?: ControlledDownloadRecord | null;
}

export interface GeneratePlacardVersionCommand {
  versionCode: string;
  publicInfoVersionId: string;
  templateName: string;
  artifactFileId?: string | null;
  publishedAt?: string | null;
}

export interface PublishPlacardVersionCommand {
  publishedAt?: string | null;
}

export const CALL_TYPES = [
  "booking",
  "complaint",
  "callback",
  "lost_and_found",
  "general_inquiry",
] as const;
export type CallType = (typeof CALL_TYPES)[number];

export const CALL_SESSION_STATUSES = ["active", "closed"] as const;
export type CallSessionStatus = (typeof CALL_SESSION_STATUSES)[number];

export const CALLBACK_TASK_STATUSES = [
  "pending",
  "claimed",
  "in_progress",
  "completed",
  "cancelled",
  "unreachable",
] as const;
export type CallbackTaskStatus = (typeof CALLBACK_TASK_STATUSES)[number];

export interface OpenCallSessionCommand {
  callType: CallType;
  callerPhone: string;
  agentId?: string;
  agentIdentityAnnounced?: boolean;
}

export interface CloseCallSessionCommand {
  endedAt?: string;
}

export interface AnnounceCallAgentIdentityCommand {
  agentId?: string;
  announcedAt?: string;
}

export interface AttachCallRecordingCommand {
  recordingId: string;
  providerRecordingRef?: string;
  recordingUrl?: string;
  startedAt?: string;
  endedAt?: string;
  agentId?: string;
}

export interface QuoteCallEtaCommand {
  etaMinutes: number;
  quotedAt?: string;
}

export interface LinkCallOrderCommand {
  orderId: string;
  allowAdditionalOrder?: boolean;
}

export interface CreateCallbackTaskCommand {
  dueAt: string;
  note?: string | null;
}

export interface CompleteCallbackTaskCommand {
  note?: string | null;
  completedAt?: string;
}

export interface CallbackTaskRecord {
  callbackTaskId: string;
  callId: string;
  callerPhone: string;
  agentId: string | null;
  linkedOrderId: string | null;
  linkedOrderIds?: string[];
  linkedCaseNo: string | null;
  linkedCaseNos?: string[];
  voiceSessionId?: string | null;
  conversationMode?:
    | "active"
    | "handoff_wait"
    | "connecting"
    | "human"
    | "closing"
    | "closed";
  handoffMediaAcked?: boolean;
  voiceTaskReceipts?: Array<{
    taskRef: string;
    operationRef: string;
    effect: string;
    status: "accepted" | "pending" | "succeeded" | "rejected" | "failed";
    resourceType: string | null;
    resourceRef: string | null;
  }>;
  dueAt: string;
  note: string | null;
  status: CallbackTaskStatus;
  createdAt: string;
  updatedAt: string;
  version?: number;
  assignedOperatorId?: string | null;
  attemptCount?: number;
  lastOutcome?: string | null;
  attempts?: Array<{
    attemptId: string;
    operatorId: string;
    outcome: string;
    notes: string | null;
    recordedAt: string;
    hangupConfirmed: boolean;
  }>;
}

export type CallRecordingState = "ready" | "pending" | "missing";

export interface CallSessionRecord {
  callId: string;
  callType: CallType;
  callerPhone: string;
  agentId: string | null;
  agentIdentityAnnounced: boolean;
  agentIdentityAnnouncedAt: string | null;
  status: CallSessionStatus;
  startedAt: string;
  endedAt: string | null;
  recordingId: string | null;
  providerRecordingRef: string | null;
  recordingUrl: string | null;
  linkedOrderId: string | null;
  linkedOrderIds?: string[];
  linkedCaseNo: string | null;
  linkedCaseNos?: string[];
  voiceSessionId?: string | null;
  conversationMode?:
    | "active"
    | "handoff_wait"
    | "connecting"
    | "human"
    | "closing"
    | "closed";
  handoffMediaAcked?: boolean;
  voiceTaskReceipts?: Array<{
    taskRef: string;
    operationRef: string;
    effect: string;
    status: "accepted" | "pending" | "succeeded" | "rejected" | "failed";
    resourceType: string | null;
    resourceRef: string | null;
  }>;
  lastEtaQuotedMinutes: number | null;
  lastEtaQuotedAt: string | null;
  callbackTask: CallbackTaskRecord | null;
  callbackTaskHistory?: CallbackTaskRecord[];
  recordingState: CallRecordingState;
  flags: string[];
}

export const COMPLAINT_CATEGORIES = [
  "late_arrival",
  "no_arrival",
  "driver_service",
  "vehicle_condition",
  "route_issue",
  "fare_dispute",
  "settlement_dispute",
  "safety_concern",
  "lost_and_found",
  "other",
] as const;
export type ComplaintCategory = (typeof COMPLAINT_CATEGORIES)[number];

export const COMPLAINT_RESOLUTION_CODES = [
  "resolved_with_apology",
  "resolved_with_refund",
  "resolved_with_credit",
  "resolved_with_corrective_action",
  "resolved_driver_warning",
  "resolved_driver_suspension",
  "resolved_no_fault",
  "resolved_duplicate",
  "resolved_withdrawn",
  "resolved_item_returned",
  "resolved_item_not_found",
  "resolved_other",
] as const;
export type ComplaintResolutionCode =
  (typeof COMPLAINT_RESOLUTION_CODES)[number];

export const COMPLAINT_CATEGORY_VALID_RESOLUTIONS: Record<
  ComplaintCategory,
  readonly ComplaintResolutionCode[]
> = {
  late_arrival: [
    "resolved_with_apology",
    "resolved_with_refund",
    "resolved_with_credit",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  no_arrival: [
    "resolved_with_apology",
    "resolved_with_refund",
    "resolved_with_credit",
    "resolved_with_corrective_action",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  driver_service: [
    "resolved_with_apology",
    "resolved_with_refund",
    "resolved_with_credit",
    "resolved_driver_warning",
    "resolved_driver_suspension",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  vehicle_condition: [
    "resolved_with_apology",
    "resolved_with_refund",
    "resolved_with_corrective_action",
    "resolved_driver_warning",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  route_issue: [
    "resolved_with_apology",
    "resolved_with_refund",
    "resolved_with_credit",
    "resolved_with_corrective_action",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  fare_dispute: [
    "resolved_with_refund",
    "resolved_with_credit",
    "resolved_with_corrective_action",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  settlement_dispute: [
    "resolved_with_refund",
    "resolved_with_credit",
    "resolved_with_corrective_action",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  safety_concern: [
    "resolved_with_apology",
    "resolved_with_corrective_action",
    "resolved_driver_warning",
    "resolved_driver_suspension",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  lost_and_found: [
    "resolved_item_returned",
    "resolved_item_not_found",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
  other: [
    "resolved_with_apology",
    "resolved_with_refund",
    "resolved_with_credit",
    "resolved_with_corrective_action",
    "resolved_no_fault",
    "resolved_duplicate",
    "resolved_withdrawn",
    "resolved_other",
  ],
};

export const COMPLAINT_CASE_STATUSES = [
  "new",
  "assigned",
  "under_investigation",
  "resolved",
  "closed",
  "reopened",
] as const;
export type ComplaintCaseStatus = (typeof COMPLAINT_CASE_STATUSES)[number];

export interface CreateComplaintCaseCommand {
  caseSource: "phone" | "web" | "app" | "ops";
  relatedOrderId?: string | null;
  relatedCallId?: string | null;
  category: ComplaintCategory;
  severity: "normal" | "high";
  description: string;
}

export interface TransferCallToComplaintCommand {
  relatedOrderId?: string | null;
  category: ComplaintCategory;
  severity: "normal" | "high";
  description: string;
}

export interface AssignComplaintCaseCommand {
  assigneeId: string;
  note?: string | null;
}

export interface AddComplaintCaseNoteCommand {
  note: string;
}

export interface ReopenComplaintCaseCommand {
  reason: string;
}

export interface ResolveComplaintCaseCommand {
  resolutionCode: ComplaintResolutionCode;
  closingNote: string;
}

export interface EscalateComplaintToIncidentCommand {
  title: string;
  severity: "low" | "medium" | "high" | "critical";
  reason: string;
}

export interface TransferCallToIncidentCommand {
  title: string;
  description: string;
  category: IncidentCategory;
  severity: IncidentSeverity;
  relatedOrderId?: string | null;
  relatedVehicleId?: string | null;
  relatedDriverId?: string | null;
}

export interface LinkComplaintToIncidentCommand {
  incidentId: string;
}

export interface ComplaintCaseRecord {
  caseNo: string;
  /** Present on cases created from the fleet settlement workflow. */
  fleetPartnerId?: string;
  relatedStatementId?: string;
  caseSource: "phone" | "web" | "app" | "ops";
  relatedOrderId: string | null;
  relatedCallId: string | null;
  relatedIncidentId: string | null;
  category: ComplaintCategory;
  severity: "normal" | "high";
  description: string;
  assigneeId: string | null;
  status: ComplaintCaseStatus;
  slaDueAt: string;
  slaBreach: boolean;
  reopenCount: number;
  resolutionCode: ComplaintResolutionCode | null;
  closingNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ComplaintTimelineEntry {
  entryId: string;
  caseNo: string;
  action:
    | "case_created"
    | "case_assigned"
    | "case_note_added"
    | "case_reopened"
    | "sla_breached"
    | "sla_recalculated"
    | "case_resolved"
    | "case_closed"
    | "escalated_to_incident"
    | "incident_linked";
  note: string;
  createdAt: string;
  /** Server-created relation between a Fleet reply note and the confirmed
   * stored attachments it was submitted with. Set only by the server at
   * write time, never parsed from client text; internal metadata that the
   * default public/Ops timeline projections omit. */
  fleetReplyAttachments?: Array<{
    attachmentId: string;
    name: string;
    size: string;
    fileSize?: number;
  }>;
}

export interface ComplaintExportViewRecord {
  complaintCase: ComplaintCaseRecord;
  timeline: ComplaintTimelineEntry[];
  exportGeneratedAt: string;
  readyForAudit: boolean;
}

// --- Billing ---
export const BILLING_DOCUMENT_STATUSES = ["draft", "issued", "paid"] as const;
export type BillingDocumentStatus = (typeof BILLING_DOCUMENT_STATUSES)[number];

export const DRIVER_PAYOUT_STATUSES = ["pending", "paid"] as const;
export type DriverPayoutStatus = (typeof DRIVER_PAYOUT_STATUSES)[number];

export interface UpdateTenantBillingProfileCommand {
  invoiceTitle: string;
  taxId?: string;
  address?: string;
  contactName?: string;
  email: string;
}

export interface TenantBillingProfile {
  tenantId: string;
  invoiceTitle: string;
  taxId: string | null;
  address: string | null;
  contactName: string | null;
  email: string;
  updatedAt: string;
}

export interface InvoiceLineRecord {
  lineId: string;
  orderId: string;
  description: string;
  amount: MoneyAmount;
  costCenterCode?: string | null;
  costCenterName?: string | null;
  ownerUserId?: string | null;
  activeFlag?: boolean | null;
  legacy_unmapped?: boolean;
  serviceBucket?: Phase1ServiceBucket;
  businessDispatchSubtype?: BusinessDispatchSubtype | null;
  channelKey?: string;
  orderSource?: OwnedOrderSource;
  partnerId?: string | null;
  partnerProgramId?: string | null;
  partnerEntrySlug?: string | null;
  eligibilityVerificationId?: string | null;
  issuerAuthorizationRef?: string | null;
  benefitReference?: string | null;
}

export interface GenerateTenantInvoiceCommand {
  tenantId: string;
  periodStart: string;
  periodEnd: string;
}

export interface TenantInvoiceRecord {
  invoiceId: string;
  tenantId: string;
  periodStart: string;
  periodEnd: string;
  amount: MoneyAmount;
  status: BillingDocumentStatus;
  artifactUrl: string | null;
  pricingVersionSnapshot: string;
  lines: InvoiceLineRecord[];
  createdAt: string;
  updatedAt: string;
}

export type TenantPayableInvoiceStatus =
  | "draft"
  | "issued"
  | "paid"
  | "overdue";

export interface TenantPayableSummary {
  tenantId: string;
  periodMonth: string;
  totalTrips: number;
  completedTrips: number;
  cancelledTrips: number;
  noShowTrips: number;
  grossAmountMinor: number;
  adjustmentAmountMinor: number;
  taxAmountMinor: number;
  payableAmountMinor: number;
  invoiceStatus: TenantPayableInvoiceStatus;
}

export interface TenantPayableLineItem {
  lineItemId: string;
  orderId: string;
  tripId: string | null;
  serviceProduct: ServiceProductType;
  costCenterCode: string | null;
  tenantServiceProgramId: string | null;
  riderId: string | null;
  baseAmountMinor: number;
  extraAmountMinor: number;
  discountAmountMinor: number;
  taxAmountMinor: number;
  payableAmountMinor: number;
}

export type TenantServiceProgramType =
  | "enterprise_dispatch"
  | "card_benefit_airport"
  | "credit_card_airport_transfer"
  | "insurance_replacement_vehicle"
  | "travel_agency_transfer"
  | "taxi_platform_forwarding";

export type TenantServiceProgramBillingMode =
  | "monthly_invoice"
  | "per_trip_invoice"
  | "partner_settlement";

export interface TenantServiceProgramRecord {
  programId: string;
  tenantId: string;
  programType: TenantServiceProgramType;
  displayName: string;
  active: boolean;
  billingMode: TenantServiceProgramBillingMode;
  pricingPlanId: string;
  eligibilityRuleId: string | null;
  serviceRuleSetId: string;
  allowedServiceProducts: ServiceProductType[];
}

export type IssuerContractSlaMetric = "pickup_punctuality" | "completion_rate";

export interface IssuerContractTerm {
  startsAt: string;
  endsAt: string | null;
  billingCycle: "monthly";
  serviceProduct: ServiceProductType;
  issuerTenantId: string;
}

export interface IssuerContractSlaTarget {
  metric: IssuerContractSlaMetric;
  thresholdPercent: number;
  comparator: "gte";
  window: "current_period";
}

export interface IssuerContractPeriodAttainment {
  period: string;
  evaluatedAt: string;
  completedTrips: number;
  totalTrips: number;
  pickupPunctualityPercent: number | null;
  completionRatePercent: number | null;
  breachedTargets: IssuerContractSlaMetric[];
}

export interface IssuerContractExceptionRecord {
  exceptionId: string;
  orderId: string;
  occurredAt: string;
  reasonCode: string;
  summary: string;
  status: "open" | "resolved";
  benefitReferenceMasked: string | null;
  issuerAuthorizationRefMasked: string | null;
}

export type IssuerContractStatus =
  | "active"
  | "at_risk"
  | "breached"
  | "inactive";

export interface IssuerContractStatusRecord {
  contractId: string;
  tenantId: string;
  programId: string;
  programCode: string;
  displayName: string;
  term: IssuerContractTerm;
  slaTargets: IssuerContractSlaTarget[];
  periodAttainment: IssuerContractPeriodAttainment;
  exceptions: IssuerContractExceptionRecord[];
  status: IssuerContractStatus;
}

export interface IssuePassengerReceiptCommand {
  orderId: string;
}

export interface PassengerReceiptRecord {
  receiptId: string;
  orderId: string;
  amount: MoneyAmount;
  artifactUrl: string | null;
  issuedAt: string;
}

export interface PublishDriverFeePlanCommand {
  planName: string;
  version: string;
  serviceFeeBps: number;
  reimbursementMode: "platform_funded" | "mixed";
}

export const FLEET_PARTNERSHIP_TYPES = [
  "driver_recruitment",
  "fleet_management",
  "vehicle_owner_group",
  "business_dispatch_fleet",
] as const;
export type FleetPartnershipType = (typeof FLEET_PARTNERSHIP_TYPES)[number];

export const DRIVER_FLEET_AFFILIATION_TYPES = [
  "recruited_by",
  "managed_by",
  "vehicle_owned_by",
  "contracted_under",
] as const;
export type DriverFleetAffiliationType =
  (typeof DRIVER_FLEET_AFFILIATION_TYPES)[number];

export const FLEET_REVENUE_SHARE_APPLIES_TO = [
  "all_trips",
  "tenant_program",
  "service_product",
  "driver_group",
  "platform_source",
] as const;
export type FleetRevenueShareAppliesTo =
  (typeof FLEET_REVENUE_SHARE_APPLIES_TO)[number];

export const FLEET_REVENUE_SHARE_FORMULAS = [
  "percent_of_gross",
  "fixed_per_trip",
  "monthly_fixed",
  "tiered_bonus",
] as const;
export type FleetRevenueShareFormula =
  (typeof FLEET_REVENUE_SHARE_FORMULAS)[number];

export interface ManageFleetHumanRoleCommand {
  /** Existing active partner entry attached to this canonical Fleet. */
  entrySlug: string;
  /** Already-linked IdP subject, not an email or client-selected role claim. */
  partnerUserRef: string;
  roleCode:
    | "fleet_partner_admin"
    | "fleet_partner_ops"
    | "fleet_partner_finance";
  enabled: boolean;
  /** Optional explicit expiry; null means the manager has not set an expiry. */
  validTo?: string | null;
}

export interface FleetHumanRoleRecord {
  entrySlug: string;
  principalId: string;
  membershipId: string;
  roleCode: ManageFleetHumanRoleCommand["roleCode"];
  status: CanonicalAccountStatus;
  validTo: string | null;
}

export interface FleetPartnerRecord {
  fleetPartnerId: string;
  /** Explicit operating-authority operator IDs; never inferred from affiliation. */
  multiTaxiOperatorIds?: string[];
  legalName: string;
  displayName: string;
  businessRegistrationNo: string;
  contactName: string;
  contactPhone: string;
  active: boolean;
  partnershipType: FleetPartnershipType;
}

export interface CreateFleetPartnerCommand {
  multiTaxiOperatorIds?: string[];
  legalName: string;
  displayName: string;
  businessRegistrationNo: string;
  contactName: string;
  contactPhone: string;
  active?: boolean;
  partnershipType: FleetPartnershipType;
}

export interface UpdateFleetPartnerCommand {
  multiTaxiOperatorIds?: string[];
  legalName?: string;
  displayName?: string;
  businessRegistrationNo?: string;
  contactName?: string;
  contactPhone?: string;
  active?: boolean;
  partnershipType?: FleetPartnershipType;
}

export interface DriverFleetAffiliationRecord {
  affiliationId: string;
  driverId: string;
  fleetPartnerId: string;
  affiliationType: DriverFleetAffiliationType;
  effectiveFrom: string;
  effectiveUntil: string | null;
  driverGroupId?: string | null;
}

export interface CreateDriverFleetAffiliationCommand {
  fleetPartnerId: string;
  affiliationType: DriverFleetAffiliationType;
  effectiveFrom: string;
  effectiveUntil?: string | null;
  driverGroupId?: string | null;
}

export interface FleetPartnerRevenueShareRuleRecord {
  ruleId: string;
  fleetPartnerId: string;
  appliesTo: FleetRevenueShareAppliesTo;
  serviceProduct?: string | null;
  tenantServiceProgramId?: string | null;
  sourcePlatform?: string | null;
  driverGroupId?: string | null;
  formula: FleetRevenueShareFormula;
  rateBps?: number | null;
  fixedAmountMinor?: number | null;
  effectiveFrom: string;
  effectiveUntil?: string | null;
}

export interface CreateFleetPartnerRevenueShareRuleCommand {
  appliesTo: FleetRevenueShareAppliesTo;
  serviceProduct?: string | null;
  tenantServiceProgramId?: string | null;
  sourcePlatform?: string | null;
  driverGroupId?: string | null;
  formula: FleetRevenueShareFormula;
  rateBps?: number | null;
  fixedAmountMinor?: number | null;
  effectiveFrom: string;
  effectiveUntil?: string | null;
}

export interface UpdateFleetPartnerRevenueShareRuleCommand {
  appliesTo?: FleetRevenueShareAppliesTo;
  serviceProduct?: string | null;
  tenantServiceProgramId?: string | null;
  sourcePlatform?: string | null;
  driverGroupId?: string | null;
  formula?: FleetRevenueShareFormula;
  rateBps?: number | null;
  fixedAmountMinor?: number | null;
  effectiveFrom?: string;
  effectiveUntil?: string | null;
}

export interface FleetPartnerStatementLineRecord {
  lineId: string;
  ruleId: string;
  formula: FleetRevenueShareFormula;
  orderId: string | null;
  driverId: string | null;
  affiliationId: string | null;
  grossEarning: MoneyAmount | null;
  driverNetAmount: MoneyAmount | null;
  shareAmount: MoneyAmount;
  completedAt: string | null;
  metadata: {
    appliesTo: FleetRevenueShareAppliesTo;
    serviceProduct: string | null;
    tenantServiceProgramId: string | null;
    sourcePlatform: string | null;
    driverGroupId: string | null;
    orderSource: OwnedOrderSource | null;
    settlementChannelKey: SettlementMatrixRecord["channelKey"];
    sponsorFunded: boolean;
    partnerId: string | null;
    partnerProgramId: string | null;
    benefitReference: string | null;
    issuerAuthorizationRef: string | null;
    reimbursementAmount: MoneyAmount | null;
  };
}

export type FleetPartnerStatementDecisionStatus =
  | "unreviewed"
  | "confirmed"
  | "disputed";

export interface ConfirmFleetPartnerStatementCommand {
  note?: string;
}

export interface DisputeFleetPartnerStatementCommand {
  reason: string;
}

export interface FleetPartnerStatementRecord {
  statementId: string;
  decisionStatus?: FleetPartnerStatementDecisionStatus;
  confirmedAt?: string | null;
  confirmedBy?: string | null;
  confirmNote?: string | null;
  disputedAt?: string | null;
  disputedBy?: string | null;
  disputeReason?: string | null;
  disputeCaseId?: string | null;
  fleetPartnerId: string;
  periodMonth: string;
  payoutStatus: DriverPayoutStatus;
  grossEarningBasis: MoneyAmount;
  driverNetAmountBasis: MoneyAmount;
  shareAmount: MoneyAmount;
  sponsorFundedTripCount: number;
  sponsorFundedGrossEarningBasis: MoneyAmount;
  sponsorFundedShareAmount: MoneyAmount;
  reimbursementAmount: MoneyAmount;
  lines: FleetPartnerStatementLineRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface FleetPartnerPortalDashboardRecord {
  fleetPartnerId: string;
  periodMonth: string;
  activeDriverCount: number;
  onlineDriverCount: number;
  dispatchEligibleDriverCount: number;
  totalVehicleCount: number;
  dispatchableVehicleCount: number;
  completedTripCount: number;
  inFlightTripCount: number;
  proofPendingTripCount: number;
  pendingStatementCount: number;
  latestStatementPeriodMonth: string | null;
  grossEarningAmount: MoneyAmount;
  shareAmount: MoneyAmount;
}

export interface FleetPartnerPortalDriverRecord {
  affiliationId: string;
  driverId: string;
  fleetPartnerId: string;
  driverGroupId: string | null;
  affiliationType: DriverFleetAffiliationType;
  effectiveFrom: string;
  effectiveUntil: string | null;
  name: string;
  workState: DriverWorkState;
  licensesValid: boolean;
  lifecycleStatus: DriverMasterLifecycleStatus;
  dispatchEligible: boolean;
  supportedServiceBuckets: Phase1ServiceBucket[];
  currentVehicleId: string | null;
  currentVehiclePlateNo: string | null;
}

export interface FleetPartnerPortalVehicleRecord {
  vehicleId: string;
  plateNo: string;
  operatingArea: string;
  supportedServiceBuckets: Phase1ServiceBucket[];
  dispatchableFlag: boolean;
  exclusivityApproved: boolean;
  insuranceStatus: "valid" | "expired";
  updatedAt: string;
  activeDriverIds: string[];
  activeDriverNames: string[];
  currentEtaMinutes: number | null;
}

export interface FleetPartnerPortalTripRecord {
  orderId: string;
  fleetPartnerId: string;
  driverId: string;
  driverName: string | null;
  vehicleId: string | null;
  vehiclePlateNo: string | null;
  status: OwnedOrderStatus | "completed";
  completedAt: string;
  orderSource: OwnedOrderSource;
  businessDispatchSubtype:
    | "enterprise_dispatch"
    | "credit_card_airport_transfer"
    | "insurance_replacement_vehicle"
    | "travel_agency_transfer";
  grossEarning: MoneyAmount;
  subsidy: MoneyAmount;
  serviceProduct: string | null;
  tenantServiceProgramId: string | null;
  sourcePlatform: string | null;
  fleetShareAmount: MoneyAmount | null;
  settlementChannelKey: SettlementMatrixRecord["channelKey"];
  sponsorFunded: boolean;
  partnerId: string | null;
  partnerProgramId: string | null;
  benefitReference: string | null;
  issuerAuthorizationRef: string | null;
  reimbursementAmount: MoneyAmount | null;
  passengerName: string | null;
  pickupAddress: string | null;
  dropoffAddress: string | null;
  reservationWindowStart: string | null;
  reservationWindowEnd: string | null;
}

export interface FleetPartnerPortalQualityMetricsRecord {
  fleetPartnerId: string;
  periodMonth: string;
  totalCompletedTrips: number;
  proofPendingTripCount: number;
  cancelledTripCount: number;
  activeDriverCount: number;
  offlineDriverCount: number;
  licenseInvalidDriverCount: number;
  nonDispatchableVehicleCount: number;
  expiredInsuranceVehicleCount: number;
  pendingStatementCount: number;
  shareAmount: MoneyAmount;
}

export interface DriverFeePlanRecord {
  feePlanId: string;
  planName: string;
  version: string;
  serviceFeeBps: number;
  reimbursementMode: "platform_funded" | "mixed";
  status: "published";
  publishedAt: string;
}

export interface GenerateDriverStatementCommand {
  periodMonth: string;
  driverId?: string;
}

export interface DriverStatementLineRecord {
  lineId: string;
  orderId: string;
  grossEarning: MoneyAmount;
  serviceFee: MoneyAmount;
  subsidy: MoneyAmount;
  netAmount: MoneyAmount;
  reimbursementRequired: boolean;
  channelKey?: string;
  orderSource?: OwnedOrderSource;
}

export interface DriverStatementRecord {
  statementId: string;
  driverId: string;
  periodMonth: string;
  receiptNo: string;
  payoutStatus: DriverPayoutStatus;
  grossEarning: MoneyAmount;
  serviceFee: MoneyAmount;
  subsidy: MoneyAmount;
  netAmount: MoneyAmount;
  feePlanVersion: string;
  lines: DriverStatementLineRecord[];
  artifactUrl?: string | null;
  artifactDownloadMetadata?: ControlledDownloadRecord | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReimbursementItemRecord {
  itemId: string;
  orderId: string;
  amount: MoneyAmount;
  reason: string;
  channelKey?: string;
}

export const REIMBURSEMENT_BATCH_WORKFLOW_STATES = [
  "draft",
  "pending_approval",
  "approved",
  "exported",
  "paid",
  "reconciled",
] as const;
export type ReimbursementBatchWorkflowState =
  (typeof REIMBURSEMENT_BATCH_WORKFLOW_STATES)[number];

export interface ReimbursementBatchRecord {
  batchId: string;
  driverId: string;
  statementId: string;
  periodMonth: string;
  status: DriverPayoutStatus;
  totalAmount: MoneyAmount;
  remittanceProofId: string | null;
  items: ReimbursementItemRecord[];
  approvedAt: string | null;
  /** First approval only. Older batches can have an approval time without a reason. */
  approvalReason?: string | null;
  paidAt: string | null;
  /**
   * Authoritative Q-ADM12 six-state workflow position. Separate from
   * `status` (which stays `pending|paid`, the shared `DriverPayoutStatus`
   * union) on purpose -- see `phase1_service_contracts_v1.md` §3.11
   * ("driver wallet 僅為讀模型，不作真值帳本") and the C080/C081 workflow
   * locator: the queue/detail six-state machine is a Billing-owned view
   * over this batch, never a rename of the shared driver payout status.
   * Monotonic: a later mutation (e.g. re-export after paid) never regresses
   * this backward.
   */
  workflowState?: ReimbursementBatchWorkflowState;
  exportedAt?: string | null;
  exportedByActorId?: string | null;
  exportReceiptId?: string | null;
  exportManifestHash?: string | null;
  exportDownloadMetadata?: ControlledDownloadRecord | null;
  reconciledAt?: string | null;
  reconciledByActorId?: string | null;
  reconciliationReason?: string | null;
  reconciliationEvidenceRef?: string | null;
  reconciliationReceiptId?: string | null;
}

export interface ApproveReimbursementBatchCommand {
  statementId: string;
  /** Non-blank when provided. Legacy clients send only the statement ID. */
  approvalReason?: string;
}

export interface MarkReimbursementPaidCommand {
  remittanceProofId?: string;
  paidAt?: string;
}

// --- Reconciliation ---
export const RECONCILIATION_ISSUE_TYPES = [
  "forwarder_status_mismatch",
  "partner_sponsor_mismatch",
] as const;
export type ReconciliationIssueType =
  (typeof RECONCILIATION_ISSUE_TYPES)[number];

export const RECONCILIATION_ISSUE_STATUSES = [
  "open",
  "assigned",
  "resolved",
  "reopened",
] as const;
export type ReconciliationIssueStatus =
  (typeof RECONCILIATION_ISSUE_STATUSES)[number];

export const RECONCILIATION_ISSUE_RESOLUTION_CODES = [
  "mirror_resynced",
  "sponsor_corrected",
  "external_owner_confirmed",
  "writeoff_approved",
  "duplicate_closed",
  "no_action_required",
  "resolved_other",
] as const;
export type ReconciliationIssueResolutionCode =
  (typeof RECONCILIATION_ISSUE_RESOLUTION_CODES)[number];

export interface ReconciliationIssueCommentRecord {
  commentId: string;
  actorId: string;
  message: string;
  artifactIds: string[];
  createdAt: string;
}

export interface CreateReconciliationIssueCommand {
  issueType: ReconciliationIssueType;
  summary: string;
  openedBy: string;
  assigneeId?: string | null;
  channelKey?: string | null;
  orderId?: string | null;
  tenantId?: string | null;
  partnerId?: string | null;
  partnerProgramId?: string | null;
  sponsorReference?: string | null;
  mirrorOrderId?: string | null;
  externalOrderId?: string | null;
  linkedReconciliationJobId?: string | null;
  comment?: string | null;
  artifactIds?: string[];
}

export interface AssignReconciliationIssueCommand {
  assigneeId: string;
  actorId: string;
  note?: string | null;
}

export interface AddReconciliationIssueCommentCommand {
  actorId: string;
  message: string;
  artifactIds?: string[];
}

export interface ResolveReconciliationIssueCommand {
  actorId: string;
  resolutionCode: ReconciliationIssueResolutionCode;
  resolutionSummary: string;
  artifactIds?: string[];
}

export interface ReopenReconciliationIssueCommand {
  actorId: string;
  reason: string;
  artifactIds?: string[];
}

export interface ReconciliationIssueForwardedFinanceContext {
  platformCode: PlatformCode;
  reconciliationReason: "sync_failed" | "manual_fallback";
  fareAuthority: DriverTaskAuthorityMode;
  settlementAuthority: DriverTaskAuthorityMode;
  driverPayoutAuthority: DriverTaskAuthorityMode;
  localLedgerMode: "shadow_only";
  note: string | null;
}

export interface ReconciliationIssueRecord {
  issueId: string;
  issueType: ReconciliationIssueType;
  source: "finance_manual" | "forwarder_auto";
  status: ReconciliationIssueStatus;
  channelKey: string;
  summary: string;
  ownerId: string | null;
  openedBy: string;
  orderId: string | null;
  tenantId: string | null;
  partnerId: string | null;
  partnerProgramId: string | null;
  sponsorReference: string | null;
  mirrorOrderId: string | null;
  externalOrderId: string | null;
  linkedReconciliationJobId: string | null;
  linkedInvoiceId: string | null;
  linkedReimbursementBatchId: string | null;
  forwardedFinanceContext: ReconciliationIssueForwardedFinanceContext | null;
  resolutionCode: ReconciliationIssueResolutionCode | null;
  resolutionSummary: string | null;
  resolvedAt: string | null;
  reopenCount: number;
  evidenceArtifactIds: string[];
  comments: ReconciliationIssueCommentRecord[];
  createdAt: string;
  updatedAt: string;
}

// --- Reports ---
/**
 * The canonical identifiers `phase1_service_contracts_v1.md` section 2.1 names,
 * and where each one lives.
 *
 * The list was prose in a specification, so "17 of 18 are present as contract
 * types" was something a person had to establish by reading, and did. This
 * makes it checkable: `tests/unit/canonical-ids.test.ts` asserts every id
 * marked `in_use` appears as a field in this package, which is the property the
 * prose was asserting informally.
 *
 * `call_point_id` is the eighteenth. It is not absent by oversight: the Call
 * Point / Concierge surface is retired and serves HTTP 404 (PRD 9.1.3), so no
 * command or record carries one. Adding a field nobody sets would make the
 * count look right and mean less than it does now. `core.call_points` still
 * exists in the database, and `call_point` is still a reserved root in
 * `TenantPartnerSummary`.
 */
export const CANONICAL_IDS = [
  { id: "tenant_id", field: "tenantId", status: "in_use" },
  { id: "partner_id", field: "partnerId", status: "in_use" },
  { id: "site_id", field: "siteId", status: "in_use" },
  { id: "call_point_id", field: "callPointId", status: "retired_surface" },
  { id: "passenger_id", field: "passengerId", status: "in_use" },
  { id: "vehicle_id", field: "vehicleId", status: "in_use" },
  { id: "driver_id", field: "driverId", status: "in_use" },
  { id: "order_id", field: "orderId", status: "in_use" },
  { id: "booking_id", field: "bookingId", status: "in_use" },
  { id: "dispatch_job_id", field: "dispatchJobId", status: "in_use" },
  { id: "attempt_id", field: "attemptId", status: "in_use" },
  { id: "assignment_id", field: "assignmentId", status: "in_use" },
  { id: "trip_id", field: "tripId", status: "in_use" },
  { id: "call_id", field: "callId", status: "in_use" },
  { id: "case_no", field: "caseNo", status: "in_use" },
  { id: "invoice_id", field: "invoiceId", status: "in_use" },
  { id: "statement_id", field: "statementId", status: "in_use" },
  { id: "package_id", field: "packageId", status: "in_use" },
] as const;

export type CanonicalIdName = (typeof CANONICAL_IDS)[number]["id"];

/**
 * The currency the platform prices, settles and reports in.
 *
 * `TWD` is the ISO 4217 code for the New Taiwan Dollar. The platform used to
 * write it two ways -- `NTD` in billing, fleet-partner, multi-taxi and
 * certificate-support, `TWD` in platform-earnings and the tenant governance
 * seeds -- from three module-local constants that each called themselves
 * `DEFAULT_CURRENCY`. Nothing reconciled them, and nothing needed to, because
 * no total spanned both halves. The first feature to cross that boundary would
 * have added two amounts whose labels disagreed.
 *
 * `NTD` is a colloquial abbreviation, not an ISO code, and an external payment
 * or accounting system will not recognise it.
 */
export const PLATFORM_CURRENCY = "TWD";

/** Recognised while `NTD`-labelled rows written before `V0084` are still around. */
export const LEGACY_PLATFORM_CURRENCY = "NTD";

/**
 * Reads a stored or inbound currency code as the platform currency.
 *
 * A migration shim, deliberately narrow: it maps only the one legacy spelling
 * of the one currency the platform uses, and leaves anything else alone so that
 * a genuinely foreign currency is still recognised as foreign rather than
 * quietly relabelled.
 */
export function normalisePlatformCurrency(currency: string): string {
  return currency === LEGACY_PLATFORM_CURRENCY ? PLATFORM_CURRENCY : currency;
}

export const REPORT_OUTPUT_FORMATS = ["csv", "xlsx", "pdf", "zip"] as const;
export type ReportOutputFormat = (typeof REPORT_OUTPUT_FORMATS)[number];

/**
 * The formats a report can actually be rendered in.
 *
 * `REPORT_OUTPUT_FORMATS` says which formats the contract names. It used to say
 * nothing about whether any of them produced a file: `format` was copied into
 * the job record, the artifact payload and the view without ever reaching a
 * renderer, so a job requested as `pdf` and one requested as `csv` came back
 * identical -- no bytes either way. The API rejects the unrendered ones now, and
 * a picker should offer only these.
 *
 * SR-REPORT-001 (N05 gap closure): xlsx and pdf renderers are now implemented
 * via exceljs and pdfkit respectively. zip remains unimplemented (filing ZIP
 * is explicitly out of scope for general reports).
 */
export const IMPLEMENTED_REPORT_OUTPUT_FORMATS = [
  "csv",
  "xlsx",
  "pdf",
] as const satisfies readonly ReportOutputFormat[];
export type ImplementedReportOutputFormat =
  (typeof IMPLEMENTED_REPORT_OUTPUT_FORMATS)[number];

export const REGULATORY_REPORT_JOB_TYPES = [
  "vehicle_roster",
  "driver_roster",
  "contract_roster",
  "insurance_roster",
  "vehicle_monthly_delta",
  "six_month_statistics",
  "fare_version_history",
  "complaint_case_detail",
  "dispatch_recording_index",
] as const;

export const OPERATIONAL_REPORT_JOB_TYPES = [
  "trip_summary",
  "monthly_trip_report",
  "revenue_summary",
  "incident_register",
  "maintenance_overview",
  "multi_taxi_trip_records",
  // Phase 1 delta (SD §1.6): daily dispatch record + six-month operations summary.
  "daily_dispatch_record",
  "six_month_operations_summary",
] as const;

export const REPORT_JOB_TYPES = [
  ...OPERATIONAL_REPORT_JOB_TYPES,
  ...REGULATORY_REPORT_JOB_TYPES,
] as const;
export type ReportJobType = (typeof REPORT_JOB_TYPES)[number];

/**
 * The report types that actually produce rows today, and therefore the only
 * ones a surface should offer or a caller should submit to `POST /reports/jobs`.
 *
 * Declaring a type in `REPORT_JOB_TYPES` says the report exists as a concept.
 * It used to say nothing about whether anything was built: an unbuilt type
 * reached `completed` with an empty result that looked exactly like a period
 * with no data. The API rejects those now, and this list is what lets a picker
 * avoid offering them in the first place.
 *
 * `multi_taxi_trip_records` is deliberately absent: it is built, but only
 * through the dedicated export endpoint that captures an access purpose.
 *
 * The API's builder registry is asserted against this list in
 * `tests/unit/reporting-filing.test.ts`, so the two cannot drift apart.
 */
export const IMPLEMENTED_REPORT_JOB_TYPES = [
  "monthly_trip_report",
  "revenue_summary",
  "daily_dispatch_record",
  "six_month_operations_summary",
  "dispatch_recording_index",
  "vehicle_roster",
  "driver_roster",
  "contract_roster",
  "insurance_roster",
  "complaint_case_detail",
  "six_month_statistics",
  "fare_version_history",
  "vehicle_monthly_delta",
  "trip_summary",
  "incident_register",
  "maintenance_overview",
] as const satisfies readonly ReportJobType[];
export type ImplementedReportJobType =
  (typeof IMPLEMENTED_REPORT_JOB_TYPES)[number];

export const REPORT_JOB_STATUSES = [
  "pending",
  "queued",
  "running",
  "completed",
  "failed",
  "expired",
] as const;
export type ReportJobStatus = (typeof REPORT_JOB_STATUSES)[number];

export interface CreateReportJobCommand {
  jobType: string;
  format: ReportOutputFormat;
  filters?: Record<string, unknown>;
  recipients?: string[];
}

export interface SettlementMatrixRecord {
  channelKey: string;
  channelLabel: string;
  orderDomain: "owned" | "forwarded";
  orderSources: string[];
  payerType: string;
  sponsorType: string;
  invoiceOwner: string;
  invoicePath: string;
  receiptOwner: string;
  driverPayoutAuthority: string;
  discountFundingSource: string;
  reimbursementRule: string;
  reconciliationPath: string;
  reportingArtifacts: string[];
  localLedgerMode: "full_service" | "shadow_only";
  notes: string;
}

export interface ReportArtifactRecord {
  artifactId: string;
  artifactType: "report" | "filing";
  downloadUrl: string;
  expiresAt: string;
  manifestHash: string;
  immutable: boolean;
}

export interface ControlledDownloadRecord {
  kind: string;
  subjectId: string;
  manifestHash: string;
  host: string;
  keyId: string;
  signedAt: string;
  expiresAt: string;
  ttlMinutes: number;
  signatureVersion: number;
  signature: string;
  downloadUrl: string;
  immutable: true;
}

export interface ReportJobRecord {
  jobId: string;
  jobType: string;
  format: ReportOutputFormat;
  status: ReportJobStatus;
  filters: Record<string, unknown>;
  artifact: ReportArtifactRecord | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchRecordingIndexRowRecord {
  orderId: string;
  orderNo: string;
  callId: string | null;
  recordingId: string | null;
  missingRecording: boolean;
  exportedAt: string;
}

/**
 * PRD 9.10.1 regulatory report rows.
 *
 * Each row is a projection of a registry record as of `exportedAt`, not a
 * stored artifact: the reports are produced on demand from current state.
 * Fields are limited to what the application layer actually holds -- the
 * database carries more about a vehicle (VIN, 車輛形式, 牌照種類) than
 * `VehicleRegistryRecord` exposes, and a roster cannot report what its source
 * does not surface.
 */
export interface VehicleRosterRowRecord {
  vehicleId: string;
  plateNo: string;
  licenseType: string | null;
  operatingArea: string;
  supportedServiceBuckets: string[];
  dispatchableFlag: boolean;
  exclusivityApproved: boolean;
  insuranceStatus: "valid" | "expired";
  supplyLifecycleStatus: string;
  blockedReasons: string[];
  updatedAt: string;
  exportedAt: string;
}

export interface DriverRosterRowRecord {
  driverId: string;
  name: string;
  supportedServiceBuckets: string[];
  workState: string;
  lifecycleStatus: string;
  licensesValid: boolean;
  dispatchEligible: boolean;
  eligibilityBlockedReasons: string[];
  createdAt: string;
  activatedAt: string | null;
  suspendedAt: string | null;
  retiredAt: string | null;
  exportedAt: string;
}

export interface ContractRosterRowRecord {
  contractId: string;
  vehicleId: string;
  partnerId: string;
  partnerType: string;
  contractType: string;
  operatingAreaId: string | null;
  serviceScope: string;
  startAt: string;
  endAt: string;
  status: "draft" | "active" | "terminated";
  lifecycleStatus: string;
  approvedBy: string | null;
  approvedAt: string | null;
  exportedAt: string;
}

export interface InsuranceRosterRowRecord {
  policyId: string;
  vehicleId: string;
  policyNo: string;
  insuranceType: string;
  insurerName: string;
  coverageAmount: number;
  startAt: string;
  endAt: string;
  status: "pending" | "active" | "expired" | "cancelled";
  lifecycleStatus: string;
  exportedAt: string;
}

/**
 * Operational report rows.
 *
 * `trip_summary` aggregates; `monthly_trip_report` lists. Both read the same
 * order feed, and keeping them distinct is the point -- a summary that is a
 * listing under another name is a second thing to maintain for no answer the
 * first does not already give.
 */
export interface TripSummaryRowRecord {
  serviceProduct: string;
  from: string | null;
  to: string | null;
  totalOrders: number;
  completedTrips: number;
  cancelledOrders: number;
  inFlightOrders: number;
  /** Completed as a share of total, rounded to four places. `null` when there were no orders. */
  completionRate: number | null;
  exportedAt: string;
}

export interface IncidentRegisterRowRecord {
  incidentId: string;
  title: string;
  category: string;
  severity: string;
  status: string;
  relatedOrderId: string | null;
  relatedVehicleId: string | null;
  relatedDriverId: string | null;
  relatedComplaintCaseNo: string | null;
  reportedBy: string;
  assignedTo: string | null;
  occurredAt: string | null;
  location: string | null;
  resolutionNote: string | null;
  serviceRecoveryActionCount: number;
  createdAt: string;
  updatedAt: string;
  exportedAt: string;
}

export interface MaintenanceOverviewRowRecord {
  maintenanceId: string;
  vehicleId: string;
  type: string;
  status: string;
  description: string;
  scheduledAt: string | null;
  completedAt: string | null;
  /** Positive when a scheduled job is past due and still not completed. */
  overdueDays: number | null;
  technician: string | null;
  cost: number | null;
  createdAt: string;
  updatedAt: string;
  exportedAt: string;
}

export interface VehicleMonthlyDeltaEntryRecord {
  vehicleId: string;
  plateNo: string;
  occurredAt: string;
  /** Present only on a removal: why the vehicle left the fleet. */
  reason: string | null;
}

export interface VehicleMonthlyDeltaRowRecord {
  /** `YYYY-MM`. */
  periodMonth: string;
  addedCount: number;
  removedCount: number;
  netChange: number;
  /** Vehicles in the registry at the end of the month. */
  closingCount: number;
  added: VehicleMonthlyDeltaEntryRecord[];
  removed: VehicleMonthlyDeltaEntryRecord[];
  exportedAt: string;
}

export interface FareVersionHistoryRowRecord {
  authorizationId: string;
  operatorId: string;
  authorityCode: string;
  businessPlanVersion: string;
  fareVersionId: string;
  status: string;
  serviceAreaCodes: string[];
  effectiveFrom: string;
  effectiveUntil: string | null;
  createdAt: string;
  updatedAt: string;
  exportedAt: string;
}

export interface ComplaintCaseDetailRowRecord {
  caseNo: string;
  caseSource: "phone" | "web" | "app" | "ops";
  category: string;
  severity: "normal" | "high";
  status: string;
  description: string;
  relatedOrderId: string | null;
  /** Masked: the index into the call recording, not the recording itself. */
  relatedCallId: string | null;
  relatedIncidentId: string | null;
  assigneeId: string | null;
  slaDueAt: string;
  slaBreach: boolean;
  reopenCount: number;
  resolutionCode: string | null;
  closingNote: string | null;
  createdAt: string;
  updatedAt: string;
  exportedAt: string;
}

export interface TenantMonthlyTripReportRowRecord {
  orderId: string;
  orderNo: string;
  tenantId: string | null;
  userId: string | null;
  costCenterCode: string | null;
  serviceProduct: string;
  businessDispatchSubtype: string | null;
  bookingId: string | null;
  status: OwnedOrderRecord["status"];
  completedAt: string | null;
  sourceMarker: "owned_mobility_order_feed";
  costCenterSourceMarker: "tenant_partner_cost_center_directory" | null;
  sourceUpdatedAt: string;
  producerRequestId: string | null;
  exportedAt: string;
}

/**
 * Every row shape a completed report job can carry.
 *
 * This union existed twice -- once in `reporting-filing.service.ts` and once in
 * `reporting-filing.repository.ts` -- along with two of its members, copied
 * field for field. Adding a report meant remembering both. It lives here now
 * because the repository persists these rows and the service produces them, so
 * neither owns it.
 */
export type ReportJobRowRecord =
  | ComplaintCaseDetailRowRecord
  | ContractRosterRowRecord
  | import("./phase1-delta-supply-eligibility").DispatchDailyRecord
  | FareVersionHistoryRowRecord
  | IncidentRegisterRowRecord
  | MaintenanceOverviewRowRecord
  | TripSummaryRowRecord
  | DispatchRecordingIndexRowRecord
  | DriverRosterRowRecord
  | InsuranceRosterRowRecord
  | import("./phase1-p5-s3-multi-taxi").MultiTaxiTripOperationalExportRow
  | import("./phase1-delta-supply-eligibility").SixMonthMonthlyOperationsSummary
  | import("./phase1-delta-supply-eligibility").SixMonthOperationsSummary
  | TenantMonthlyTripReportRowRecord
  | VehicleMonthlyDeltaRowRecord
  | VehicleRosterRowRecord;

export interface PartnerRevenueSummaryRowRecord {
  orderId: string;
  orderNo: string;
  tenantId: string | null;
  costCenterCode: string | null;
  costCenterName: string | null;
  ownerUserId: string | null;
  activeFlag: boolean | null;
  legacy_unmapped: boolean;
  partnerId: string;
  partnerProgramId: string | null;
  partnerEntrySlug: string;
  eligibilityVerificationId: string | null;
  issuerAuthorizationRef: string | null;
  benefitReference: string | null;
  businessDispatchSubtype: BusinessDispatchSubtype;
  status: OwnedOrderStatus;
  amount: MoneyAmount;
  completedAt: string | null;
  exportedAt: string;
}

export interface ReportJobDetailRecord extends ReportJobRecord {
  artifact:
    | (ReportArtifactRecord & {
        downloadMetadata: ControlledDownloadRecord;
      })
    | null;
  evidenceGovernance?: EvidenceSubjectGovernanceRecord | null;
  rows?: DispatchRecordingIndexRowRecord[];
  partnerRevenueRows?: PartnerRevenueSummaryRowRecord[];
  settlementMatrix?: SettlementMatrixRecord[];
}

export const PHASE2_REGULATORY_REPORT_JOB_TYPES = [
  "daily_ops_report",
  "trip_report",
  "takeover_report",
  "fsd_session_report",
  "telemetry_completeness_report",
  "incident_report",
] as const;
export type Phase2RegulatoryReportJobType =
  (typeof PHASE2_REGULATORY_REPORT_JOB_TYPES)[number];

export interface CreateRegulatoryReportJobCommand {
  reportType: Phase2RegulatoryReportJobType;
  format: ReportOutputFormat;
  filters?: Record<string, unknown>;
}

export interface RegulatoryReportEvidenceTraceRecord {
  evidenceId: string;
  sourceModule: string;
  sourceType: string;
  sourceId: string;
  occurredAt: string | null;
  manifestHash: string;
  summary: string;
  record: Record<string, unknown>;
}

export interface RegulatoryReportSectionRecord {
  sectionId: string;
  title: string;
  summary: string;
  rowCount: number;
  evidenceCount: number;
  payload: Record<string, unknown>;
}

export interface RegulatoryReportPeriodRecord {
  from: string | null;
  to: string | null;
  asOf: string | null;
}

export interface RegulatoryReportJobRecord {
  jobId: string;
  reportType: Phase2RegulatoryReportJobType;
  format: ReportOutputFormat;
  status: ReportJobStatus;
  filters: Record<string, unknown>;
  artifact: ReportArtifactRecord | null;
  rowCount: number;
  evidenceCount: number;
  reportPeriod: RegulatoryReportPeriodRecord;
  generatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RegulatoryReportJobDetailRecord extends RegulatoryReportJobRecord {
  artifact:
    | (ReportArtifactRecord & {
        downloadMetadata: ControlledDownloadRecord;
      })
    | null;
  evidenceGovernance?: EvidenceSubjectGovernanceRecord | null;
  rows: Record<string, unknown>[];
  evidenceTrace: RegulatoryReportEvidenceTraceRecord[];
  sections: RegulatoryReportSectionRecord[];
}

export interface RegulatoryComplianceSummaryCoverageRecord {
  reportType: Phase2RegulatoryReportJobType;
  latestJobId: string | null;
  status: ReportJobStatus | null;
  generatedAt: string | null;
  rowCount: number;
  evidenceCount: number;
  artifactId: string | null;
}

export interface RegulatoryComplianceSummaryRecord {
  experimentId: string;
  experimentVersionId: string | null;
  programCode: string | null;
  asOf: string;
  generatedAt: string;
  generatedBy: string | null;
  authorizationStatus: SandboxAuthorizationStatus | null;
  snapshotHashSha256: string;
  jurisdictionCodes: string[];
  approvalDocumentCount: number;
  requiredCapabilityCount: number;
  operatingAreaCount: number;
  routeCount: number;
  vehicleEnrollmentCount: number;
  telemetryConfiguredVehicleCount: number;
  telemetryGapVehicleCount: number;
  activeTakeoverCount: number;
  takeoverDiscrepancyCount: number;
  openIncidentCount: number;
  openNotificationCount: number;
  reportCoverage: RegulatoryComplianceSummaryCoverageRecord[];
  notes: string[];
}

export interface SandboxKpiBaselineWindowRecord {
  targetStatus: "baseline_collecting";
  configuredDays: number;
  configuredTrips: number;
  collectionStartAt: string | null;
  evaluatedAt: string;
  elapsedDays: number;
  tripsCollected: number;
  ready: boolean;
  readinessReason: "days" | "trips" | "collecting";
}

export interface SandboxKpiTargetRecord {
  key:
    | "readiness"
    | "eligibility"
    | "provider_completeness"
    | "takeover_correlation"
    | "freeze_success"
    | "fallback_success"
    | "notification_timeliness"
    | "telemetry_freshness"
    | "export_success"
    | "legal_hold_release_cycle";
  label: string;
  targetStatus: "baseline_collecting";
  measurementKind:
    | "count"
    | "percentage"
    | "duration_hours"
    | "duration_minutes"
    | "status";
  value: number | string | null;
  unit: string | null;
  numerator: number | null;
  denominator: number | null;
  observedAt: string | null;
  note: string | null;
}

export interface SandboxSafetyGateRecord {
  key: string;
  label: string;
  hardAlert: true;
  failClosed: true;
  state: "pass" | "alert" | "unknown";
  reason: string | null;
  observedAt: string | null;
}

export interface SandboxKpiDashboardRecord {
  experimentId: string;
  experimentVersionId: string | null;
  programCode: string | null;
  asOf: string;
  generatedAt: string;
  generatedBy: string | null;
  baselineWindow: SandboxKpiBaselineWindowRecord;
  targets: SandboxKpiTargetRecord[];
  safetyGates: SandboxSafetyGateRecord[];
}

export interface GenerateResumeAuthorizationDossierCommand {
  asOf?: string | null;
  actorId?: string | null;
  note?: string | null;
}

export interface ResumeAuthorizationDossierSourceRecord {
  sourceType: string;
  sourceId: string;
  manifestHash: string | null;
  description: string;
}

export interface ResumeAuthorizationDossierSectionRecord {
  sectionId: string;
  title: string;
  summary: string;
  evidenceCount: number;
  payload: Record<string, unknown>;
}

export interface ResumeAuthorizationDossierRecord {
  dossierId: string;
  experimentId: string;
  experimentVersionId: string | null;
  asOf: string;
  generatedAt: string;
  generatedBy: string | null;
  authorizationStatus: SandboxAuthorizationStatus | null;
  manifestHash: string;
  immutable: true;
  artifact:
    | (ReportArtifactRecord & {
        downloadMetadata: ControlledDownloadRecord;
      })
    | null;
  complianceSummary: RegulatoryComplianceSummaryRecord;
  complianceSnapshot: SandboxComplianceSnapshotRecord;
  reportJobs: RegulatoryReportJobRecord[];
  sections: ResumeAuthorizationDossierSectionRecord[];
  sourceRefs: ResumeAuthorizationDossierSourceRecord[];
  evidenceGovernance?: EvidenceSubjectGovernanceRecord | null;
}

export const FILING_PACKAGE_TYPES = [
  "filing",
  "monthly_report",
  "audit_request",
] as const;
export type FilingPackageType = (typeof FILING_PACKAGE_TYPES)[number];

export const FILING_PACKAGE_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
] as const;
export type FilingPackageStatus = (typeof FILING_PACKAGE_STATUSES)[number];

export interface GenerateFilingPackageCommand {
  packageType: FilingPackageType;
  scope?: Record<string, unknown>;
  period?: Record<string, unknown>;
}

export interface PackageItemRecord {
  itemId: string;
  packageId: string;
  itemType: string;
  artifactId: string;
  manifestHash: string;
}

export interface FilingPackageManifestEntryRecord {
  itemId: string;
  itemType: string;
  artifactId: string;
  manifestHash: string;
}

export interface FilingPackageManifestRecord {
  manifestId: string;
  generatedAt: string;
  entryCount: number;
  entries: FilingPackageManifestEntryRecord[];
  checksum: string;
  immutable: true;
}

export interface FilingPackageRecord {
  packageId: string;
  packageType: FilingPackageType;
  status: FilingPackageStatus;
  artifactZipUrl: string | null;
  artifactPdfUrl: string | null;
  manifestHash: string | null;
  items: PackageItemRecord[];
  generatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FilingPackageListRecord extends FilingPackageRecord {
  immutable?: boolean;
}

export interface FilingPackageDownloadRecord {
  zip: ControlledDownloadRecord;
  pdf: ControlledDownloadRecord;
}

export interface FilingPackageDetailRecord extends FilingPackageRecord {
  immutable: true;
  manifest: FilingPackageManifestRecord | null;
  downloadMetadata: FilingPackageDownloadRecord | null;
  evidenceGovernance?: EvidenceSubjectGovernanceRecord | null;
}

// --- Forwarder Orders ---
export const FORWARDED_ORDER_STATUSES = [
  "received",
  "broadcasted",
  "accept_pending",
  "confirmed_by_platform",
  "completed_synced",
  "lost_race",
  "cancelled_by_platform",
  "sync_failed",
] as const;
export type ForwardedOrderStatus = (typeof FORWARDED_ORDER_STATUSES)[number];

export const ADAPTER_HEALTH_STATUSES = ["healthy", "degraded", "down"] as const;
export type AdapterHealthStatus = (typeof ADAPTER_HEALTH_STATUSES)[number];

export const ADAPTER_HEALTH_REASONS = [
  "none",
  "platform",
  "auth",
  "webhook",
  "rate_limit",
  "credential",
  "stub",
] as const;
export type AdapterHealthReason = (typeof ADAPTER_HEALTH_REASONS)[number];

export const ADAPTER_CREDENTIAL_STATUSES = [
  "unknown",
  "valid",
  "invalid",
  "expired",
  "not_configured",
  "stub",
] as const;
export type AdapterCredentialStatus =
  (typeof ADAPTER_CREDENTIAL_STATUSES)[number];

export const ADAPTER_AUTH_STATUSES = [
  "unknown",
  "authenticated",
  "reauth_required",
  "invalid",
  "stub",
] as const;
export type AdapterAuthStatus = (typeof ADAPTER_AUTH_STATUSES)[number];

export const ADAPTER_WEBHOOK_STATUSES = [
  "not_applicable",
  "unknown",
  "healthy",
  "failing",
  "not_configured",
  "stub",
] as const;
export type AdapterWebhookStatus = (typeof ADAPTER_WEBHOOK_STATUSES)[number];

export const ADAPTER_RATE_LIMIT_STATUSES = [
  "unknown",
  "ok",
  "limited",
  "cooldown",
  "stub",
] as const;
export type AdapterRateLimitStatus =
  (typeof ADAPTER_RATE_LIMIT_STATUSES)[number];

export const FORWARDER_ADAPTER_MODES = [
  "stub",
  "api",
  "webhook",
  "hybrid",
] as const;
export type ForwarderAdapterMode = (typeof FORWARDER_ADAPTER_MODES)[number];

export const FORWARDER_ADAPTER_PRODUCTION_STATUSES = [
  "stub",
  "configuration_required",
  "production_ready",
] as const;
export type ForwarderAdapterProductionStatus =
  (typeof FORWARDER_ADAPTER_PRODUCTION_STATUSES)[number];

export interface ForwarderAdapterCapabilitySummary {
  mode: ForwarderAdapterMode;
  productionStatus: ForwarderAdapterProductionStatus;
  supportsInboundWebhook: boolean;
  supportsOutboundActions: boolean;
  supportedWebhookEvents: string[];
  notes: string[];
}

export interface IngestExternalOrderCommand {
  platformCode: PlatformCode;
  externalOrderId: string;
  payload?: Record<string, unknown>;
}

export interface BroadcastForwardedOrderCommand {
  candidateDriverIds: string[];
}

export interface RelayDriverAcceptCommand {
  driverId: string;
}

export interface DriverForwardedOrderAcceptCommand {
  driverId?: string;
  expectedOfferEpoch?: number;
}

export interface RelayDriverRejectCommand {
  driverId: string;
  reason?: string | null;
}

export interface DriverForwardedOrderRejectCommand {
  driverId?: string;
  reason?: string | null;
  expectedOfferEpoch?: number;
}

export interface SyncForwardedOrderStatusCommand {
  nativeStatus: string;
  payload?: Record<string, unknown>;
}

export interface ReportForwarderSyncFailureCommand {
  errorCode: string;
  errorMessage: string;
  retryable: boolean;
  nativeStatus?: string | null;
  manualFallbackReason?: string | null;
  payload?: Record<string, unknown>;
}

export interface EngageForwarderManualFallbackCommand {
  reason: string;
  requestedBy?: string | null;
  notes?: string | null;
}

export interface CompleteForwarderReconciliationCommand {
  nativeStatus: string;
  mismatchCount: number;
  notes?: string | null;
  payload?: Record<string, unknown>;
}

export interface ForwardedOrderFinanceContext {
  fareAuthority: "external_platform";
  settlementAuthority: "external_platform";
  driverPayoutAuthority: "external_platform";
  localLedgerMode: "shadow_only";
}

export interface ForwarderSyncErrorRecord {
  code: string;
  message: string;
  retryable: boolean;
  failedAt: string;
  nativeStatus: string | null;
  payload: Record<string, unknown>;
}

export interface ForwardedOrderManualFallbackRecord {
  required: boolean;
  reason: string | null;
  requestedAt: string | null;
  requestedBy: string | null;
  notes: string | null;
}

export interface ForwardedOrderDriverActionAuditBinding {
  auditId: string;
  requestId: string;
  actionName: string;
  driverId: string;
  offerEpoch: number;
  action: Extract<DriverTaskAction, "accept" | "reject">;
  actorType?: AuditLogRecord["actorType"];
  tenantId?: string | null;
  createdAt?: string;
}

export interface ForwardedOrderRecord {
  mirrorOrderId: string;
  platformCode: PlatformCode;
  externalOrderId: string;
  orderDomain: "forwarded";
  dispatchSemantics: "forwarder_broadcast";
  status: ForwardedOrderStatus;
  candidateDriverIds: string[];
  acceptedDriverId: string | null;
  lastNativeStatus: string | null;
  payload: Record<string, unknown>;
  authoritativeSnapshot: Record<string, unknown>;
  financeContext: ForwardedOrderFinanceContext;
  lastSyncError: ForwarderSyncErrorRecord | null;
  manualFallback: ForwardedOrderManualFallbackRecord;
  reconciliationJob: ReconciliationJobRecord | null;
  offerEpoch?: number;
  driverActionAudits?: ForwardedOrderDriverActionAuditBinding[];
  // Cross-instance claim on the right to call the platform adapter's accept
  // endpoint for one specific (offerEpoch, driverId) round, persisted on the
  // same canonical row so a second service instance racing the same relay
  // can detect an in-progress (or just-completed) claim via one more
  // read/write of this row instead of calling the adapter a second time.
  acceptRelayClaim?: ForwardedOrderAcceptRelayClaim | null;
  acceptRelayClaims?: Record<string, ForwardedOrderAcceptRelayClaim> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ForwardedOrderAcceptRelayClaim {
  offerEpoch: number;
  driverId: string;
  requestId: string;
  // Identifies the SERVICE PROCESS INSTANCE holding this claim (distinct
  // from `requestId`, which a retried client request can legitimately reuse
  // across two different instances, e.g. behind a load balancer).
  instanceId: string;
  // Uniquely identifies this specific claim acquisition so neither
  // same-process concurrent callers nor a delayed release from an earlier
  // expired acquisition can collide with a newer claim holder.
  claimId?: string;
  // Distinguishes pre-dispatch `"claimed"` (recoverable after staleness timeout
  // if the holder crashed before calling the adapter) from `"dispatched"` (external
  // adapter.accept has been committed for dispatch and must NOT be reclaimed
  // on timeout by a same-round retry).
  state?: "claimed" | "dispatched";
  dispatchedAt?: string | null;
  claimedAt: string;
}

export const FORWARDED_DRIVER_ACTION_OUTCOMES = [
  "accept_pending",
  "confirmed_by_platform",
  "completed_synced",
  "lost_race",
  "cancelled_by_platform",
  "sync_failed",
  "rejected",
] as const;
export type ForwardedDriverActionOutcome =
  (typeof FORWARDED_DRIVER_ACTION_OUTCOMES)[number];

export interface ForwardedDriverActionCorrelationIds {
  mirrorOrderId: string;
  reconciliationJobId: string | null;
}

export interface ForwardedDriverActionResponse {
  action: Extract<DriverTaskAction, "accept" | "reject">;
  outcome: ForwardedDriverActionOutcome;
  driverMessage: string;
  taskView: UnifiedDriverTaskView | null;
  managementCorrelationIds: ForwardedDriverActionCorrelationIds;
  actionReceipt?: ActionReceipt;
}

export interface AdapterHealthRecord {
  platformCode: PlatformCode;
  status: AdapterHealthStatus;
  reason: AdapterHealthReason;
  capabilitySummary: ForwarderAdapterCapabilitySummary;
  credentialStatus: AdapterCredentialStatus;
  authStatus: AdapterAuthStatus;
  webhookStatus: AdapterWebhookStatus;
  rateLimitStatus: AdapterRateLimitStatus;
  lastCheckedAt: string;
  lastError: string | null;
  lastWebhookReceivedAt: string | null;
  lastRateLimitAt: string | null;
  lastAuthFailureAt: string | null;
}

export interface ReconciliationJobRecord {
  reconciliationJobId: string;
  mirrorOrderId: string;
  platformCode: PlatformCode;
  externalOrderId: string;
  reason: "sync_failed" | "manual_fallback";
  status: "queued" | "completed";
  mismatchCount: number;
  notes: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ForwarderReconciliationIssue {
  reconciliationJob: ReconciliationJobRecord;
  mirrorOrderId: string;
  platformCode: PlatformCode;
  externalOrderId: string;
  status: ForwardedOrderStatus;
  acceptedDriverId: string | null;
  lastSyncError: ForwarderSyncErrorRecord | null;
  financeContext: ForwardedOrderFinanceContext;
  manualFallback: ForwardedOrderManualFallbackRecord;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// W7-001D: Async job accepted responses
//
// These are the canonical accepted responses from POST command endpoints that
// trigger background / async jobs. The HTTP response body carries only the
// allocated job identifier and the initial status ("queued"), allowing the
// caller to poll the GET endpoint for completion.
// ---------------------------------------------------------------------------

export interface ReportJobAccepted {
  jobId: string;
  status: "queued";
}

export interface FilingPackageAccepted {
  packageId: string;
  status: "queued";
}

// ---------------------------------------------------------------------------
// W7-001D: Canonical webhook event payload (wire contract)
//
// Webhook deliveries use this envelope on the wire (already snake_case because
// they are published directly by the webhook runtime, not via the API layer).
// ---------------------------------------------------------------------------

export interface WebhookEventPayload<T = Record<string, unknown>> {
  event: string;
  deliveryId: string;
  occurredAt: string;
  tenantId: string;
  data: T;
}

// ---------------------------------------------------------------------------
// W7-001D: Download artifact wire contract
//
// Signed download responses carry these fields.  The SnakeCaseInterceptor
// converts camelCase TypeScript keys to snake_case for the HTTP wire.
// ---------------------------------------------------------------------------

export interface SignedDownloadResponse {
  downloadUrl: string;
  expiresAt: string;
  manifestHash: string;
  keyId: string;
  signatureVersion: number;
}

// ---------------------------------------------------------------------------
// W7-001D: Async job status poll response (wire contract)
//
// Polled via GET /reports/jobs/:jobId and GET /filing-packages/:packageId.
// The full record types (ReportJobRecord, FilingPackageRecord) are the
// canonical TypeScript types; these will be serialised to snake_case over wire.
// ---------------------------------------------------------------------------

export const ASYNC_JOB_TERMINAL_STATUSES = [
  "completed",
  "failed",
  "expired",
] as const;
export type AsyncJobTerminalStatus =
  (typeof ASYNC_JOB_TERMINAL_STATUSES)[number];

// ---------------------------------------------------------------------------
// W8-001A: Feature flags for client integration rollout
//
// GET /api/admin/flags        -> FeatureFlagSummary
// GET /api/admin/flags/:key   -> FeatureFlag
// PATCH /api/admin/flags/:key -> FeatureFlag
// GET /api/admin/flags/:key/enabled -> { key: string; enabled: boolean }
// ---------------------------------------------------------------------------

export interface FeatureFlag {
  key: string;
  enabled: boolean;
  description: string;
  tenantId?: string;
  updatedAt: string;
}

export interface FeatureFlagSummary {
  flags: FeatureFlag[];
  notes: string[];
}

export interface FeatureFlagTenantOverrideCommand {
  enabled: boolean;
  description?: string;
}

// ---------------------------------------------------------------------------
// W8-001E: Ops and driver domain completion
//
// Incident, maintenance, shift/attendance, and driver settings contracts.
// ---------------------------------------------------------------------------

export const INCIDENT_STATUSES = [
  "open",
  "investigating",
  "resolved",
  "closed",
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const INCIDENT_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_CATEGORIES = [
  "safety",
  "vehicle_damage",
  "passenger_injury",
  "driver_injury",
  "property_damage",
  "weather",
  "traffic",
  "operational",
  "other",
] as const;
export type IncidentCategory = (typeof INCIDENT_CATEGORIES)[number];

export interface CreateIncidentCommand {
  title: string;
  description: string;
  category: IncidentCategory;
  severity: IncidentSeverity;
  relatedOrderId?: string;
  relatedVehicleId?: string;
  relatedDriverId?: string;
  reportedBy: string;
  occurredAt?: string;
  location?: string;
}

export const INCIDENT_ESCALATION_TARGETS = [
  "ops_supervisor",
  "dispatch_manager",
  "safety_officer",
  "roc_duty",
] as const;
export type IncidentEscalationTarget =
  (typeof INCIDENT_ESCALATION_TARGETS)[number];

export interface UpdateIncidentCommand {
  status?: IncidentStatus;
  assignedTo?: string;
  resolutionNote?: string;
  escalationTarget?: IncidentEscalationTarget | null;
  severity?: IncidentSeverity;
  category?: IncidentCategory;
}

export interface ExtendDriverMatchingSuppressionCommand {
  reason: string;
  expiresAt?: string;
  extendByHours?: number;
}

export interface CreateIncidentFromDispatchExceptionCommand {
  orderId: string;
  exceptionReasonCode: string;
  exceptionNote?: string;
  severity: IncidentSeverity;
  escalationTarget?: IncidentEscalationTarget;
  reportedBy: string;
}

export interface RecordServiceRecoveryActionCommand {
  actionType:
    | "passenger_recontact"
    | "fare_adjustment"
    | "redispatch_ordered"
    | "voucher_issued"
    | "apology_sent"
    | "driver_reassigned"
    | "other";
  note: string;
  actor: string;
}

export interface ServiceRecoveryActionRecord {
  actionId: string;
  incidentId: string;
  actionType: string;
  note: string;
  actor: string;
  createdAt: string;
}

export interface IncidentRecord {
  incidentId: string;
  title: string;
  description: string;
  category: IncidentCategory;
  severity: IncidentSeverity;
  status: IncidentStatus;
  relatedOrderId: string | null;
  relatedVehicleId: string | null;
  relatedDriverId: string | null;
  relatedComplaintCaseNo: string | null;
  reportedBy: string;
  assignedTo: string | null;
  escalationTarget: IncidentEscalationTarget | null;
  sourceDispatchExceptionOrderId: string | null;
  occurredAt: string | null;
  location: string | null;
  resolutionNote: string | null;
  serviceRecoveryActions: ServiceRecoveryActionRecord[];
  availableActions?: ResourceActionDescriptor[];
  matchingSuppression?: DriverMatchingSuppression | null;
  opsInstructions?: DriverOpsInstruction[];
  actionReceipt?: ActionReceipt;
  createdAt: string;
  updatedAt: string;
}

export interface IncidentTimelineEntry {
  entryId: string;
  incidentId: string;
  action: string;
  note: string;
  actor: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

export const MAINTENANCE_STATUSES = [
  "scheduled",
  "in_progress",
  "completed",
  "cancelled",
  "overdue",
] as const;
export type MaintenanceStatus = (typeof MAINTENANCE_STATUSES)[number];

export const MAINTENANCE_TYPES = [
  "scheduled_service",
  "repair",
  "inspection",
  "recall",
  "tire_replacement",
  "oil_change",
  "brake_service",
  "other",
] as const;
export type MaintenanceType = (typeof MAINTENANCE_TYPES)[number];

export interface CreateMaintenanceRecordCommand {
  vehicleId: string;
  type: MaintenanceType;
  description: string;
  scheduledAt?: string;
  completedAt?: string;
  technician?: string;
  cost?: number;
  notes?: string;
}

export interface UpdateMaintenanceRecordCommand {
  status?: MaintenanceStatus;
  completedAt?: string;
  technician?: string;
  cost?: number;
  notes?: string;
}

export interface MaintenanceRecord {
  maintenanceId: string;
  vehicleId: string;
  type: MaintenanceType;
  description: string;
  status: MaintenanceStatus;
  scheduledAt: string | null;
  completedAt: string | null;
  technician: string | null;
  cost: number | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Shift & Attendance
// ---------------------------------------------------------------------------

export const SHIFT_STATUSES = ["active", "completed", "abandoned"] as const;
export type ShiftStatus = (typeof SHIFT_STATUSES)[number];

export interface ClockInCommand {
  driverId: string;
  vehicleId?: string;
  location?: string;
  odometer?: number;
}

export interface ClockOutCommand {
  driverId: string;
  location?: string;
  odometer?: number;
  notes?: string;
}

export interface ShiftRecord {
  shiftId: string;
  driverId: string;
  vehicleId: string | null;
  status: ShiftStatus;
  clockedInAt: string;
  clockedOutAt: string | null;
  startLocation: string | null;
  endLocation: string | null;
  startOdometer: number | null;
  endOdometer: number | null;
  notes: string | null;
  totalHours: number | null;
  updatedAt?: string;
}

export interface AttendanceRecord {
  attendanceId: string;
  driverId: string;
  shiftId: string;
  date: string;
  clockedInAt: string;
  clockedOutAt: string | null;
  totalHours: number | null;
  status: "present" | "partial" | "absent";
}

// ---------------------------------------------------------------------------
// Driver Settings / Profile
// ---------------------------------------------------------------------------

// Only owned dispatch currently supports automatic acceptance. Forwarder
// platform codes must not grant authority over an external provider's offers.
export type DriverAutoAcceptPreferences = { owned?: boolean };

export interface DriverSettings {
  driverId: string;
  language: string;
  notificationsEnabled: boolean;
  /** Legacy preference only. Never implies consent on any platform. */
  autoAcceptEnabled: boolean;
  autoAcceptByPlatform?: DriverAutoAcceptPreferences;
  /** Server capability. Not writable through settings. */
  autoAcceptAllowed?: DriverAutoAcceptPreferences;
  /** Kilometres. Null uses the owned dispatch default of 5 km. */
  maxAcceptRadius: number | null;
  preferredAreas: string[];
  updatedAt: string;
}

export interface UpdateDriverSettingsCommand {
  language?: string;
  notificationsEnabled?: boolean;
  autoAcceptEnabled?: boolean;
  autoAcceptByPlatform?: DriverAutoAcceptPreferences;
  maxAcceptRadius?: number | null;
  preferredAreas?: string[];
}

export interface DriverProfileEmergencyContact {
  name: string;
  phone: string;
  relationship: string | null;
}

export interface DriverProfileBankAccount {
  bankName: string;
  accountName: string;
  accountNumberMasked: string;
}

export interface DriverProfileRecord {
  driverId: string;
  name: string;
  /** Explicitly supplied surname; absent on legacy profiles, never inferred from name. */
  driverSurname?: string;
  phone: string | null;
  email: string | null;
  photoUrl: string | null;
  emergencyContact: DriverProfileEmergencyContact | null;
  bankAccount: DriverProfileBankAccount | null;
  deviceBindings: DriverDeviceBindingSummary[];
  updatedAt: string;
  actionReceipt?: ActionReceipt;
  refresh?: UiRefreshMetadata;
}

export interface CreateDriverProfileCommand {
  name: string;
  /** Nonempty text, trimmed like name with no length cap; omission leaves surname absent. */
  driverSurname?: string;
  phone?: string | null;
  email?: string | null;
  photoUrl?: string | null;
  emergencyContact?: DriverProfileEmergencyContact | null;
  bankAccount?: DriverProfileBankAccount | null;
}

export interface UpdateDriverProfileCommand {
  name?: string;
  /** Nonempty text, trimmed like name with no length cap; omission preserves surname. No clear/null. */
  driverSurname?: string;
  phone?: string | null;
  email?: string | null;
  photoUrl?: string | null;
  emergencyContact?: DriverProfileEmergencyContact | null;
  bankAccount?: DriverProfileBankAccount | null;
}

// ---------------------------------------------------------------------------
// Platform Admin — Control-Plane Authority Types
// ---------------------------------------------------------------------------

export const PLATFORM_TENANT_MODULES = [
  "enterprise_dispatch",
  "billing",
  "reporting",
  "webhooks",
] as const;
export type PlatformTenantModule = (typeof PLATFORM_TENANT_MODULES)[number];

export interface PlatformTenantQuotaSummary {
  activeDrivers: number;
  monthlyBookings: number;
  monthlyApiCalls: number;
}

export const PLATFORM_TENANT_ROLLOUT_STAGES = [
  "sandbox",
  "pilot",
  "production",
] as const;
export type PlatformTenantRolloutStage =
  (typeof PLATFORM_TENANT_ROLLOUT_STAGES)[number];

export const PLATFORM_TENANT_GATE_STATUSES = [
  "pending",
  "ready",
  "approved",
  "blocked",
] as const;
export type PlatformTenantGateStatus =
  (typeof PLATFORM_TENANT_GATE_STATUSES)[number];

export const PLATFORM_TENANT_INTEGRATION_MODES = [
  "none",
  "api_key",
  "api_key_and_webhook",
  "partner_managed",
] as const;
export type PlatformTenantIntegrationMode =
  (typeof PLATFORM_TENANT_INTEGRATION_MODES)[number];

export interface PlatformTenantBootstrapRoleDefault {
  roleCode: string;
  displayName: string;
  required: boolean;
  invitedAt: string | null;
  acknowledgedAt: string | null;
}

export interface PlatformTenantBillingBaseline {
  invoiceTitle: string;
  contactName: string;
  email: string;
}

export interface PlatformTenantBootstrapDefaults {
  roleDefaults: PlatformTenantBootstrapRoleDefault[];
  billingBaseline: PlatformTenantBillingBaseline;
  notificationSubscriptions: TenantNotificationSubscription[];
  webhookEvents: string[];
}

export interface PlatformTenantIntegrationPackage {
  mode: PlatformTenantIntegrationMode;
  apiKeyScopes: string[];
  sandboxBaseUrl: string | null;
  productionBaseUrl: string | null;
}

export interface PlatformTenantRolloutState {
  stage: PlatformTenantRolloutStage;
  sandboxStatus: PlatformTenantGateStatus;
  pilotStatus: PlatformTenantGateStatus;
  productionStatus: PlatformTenantGateStatus;
  cutoverOwner: string | null;
  rollbackOwner: string | null;
  rollbackPrepared: boolean;
  lastPromotedAt: string | null;
  notes: string | null;
}

export interface PlatformAdminTenantRecord {
  id: string;
  code: string;
  name: string;
  status: "draft" | "active" | "paused" | "rollback_hold";
  enabledModules: PlatformTenantModule[];
  quotas: PlatformTenantQuotaSummary;
  bootstrapDefaults: PlatformTenantBootstrapDefaults;
  integrationPackage: PlatformTenantIntegrationPackage;
  rollout: PlatformTenantRolloutState;
  createdAt: string;
  updatedAt: string;
}

export interface PlatformTenantGovernanceSummaryQuery {
  page?: number;
  pageSize?: number;
}

export type PlatformTenantGovernanceAlertFlag =
  | "no_approvers_configured"
  | "quota_above_95_percent"
  | "pending_approval_over_48h"
  | "rollback_hold"
  | "blocked_rollout_gate"
  | "expired_credentials"
  | "expiring_contract";

export interface PlatformTenantGovernanceSummaryRow {
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantStatus: PlatformAdminTenantRecord["status"];
  tenantRolloutStage: PlatformTenantRolloutStage;
  tenantRolloutGateStatus: PlatformTenantGateStatus;
  costCenterCount: number;
  activeRuleCount: number;
  monthlyQuotaPercentUsed: number;
  pendingApprovalCount: number;
  oldestPendingApprovalAgeHours: number | null;
  alertFlags: PlatformTenantGovernanceAlertFlag[];
}

export type PlatformTenantGovernanceSummaryResponse =
  ApiListData<PlatformTenantGovernanceSummaryRow>;

export interface CreatePlatformTenantCommand {
  name: string;
  code: string;
  status?: "active" | "inactive";
  enabledModules?: PlatformTenantModule[];
  quotas?: Partial<PlatformTenantQuotaSummary>;
  integrationMode?: PlatformTenantIntegrationMode;
  bootstrapAdminEmail?: string;
  sandboxBaseUrl?: string | null;
}

export interface UpdatePlatformTenantOnboardingCommand {
  billingBaseline?: Partial<PlatformTenantBillingBaseline>;
  roleDefaults?: PlatformTenantBootstrapRoleDefault[];
  notificationSubscriptions?: TenantNotificationSubscription[];
  webhookEvents?: string[];
  integrationPackage?: Partial<PlatformTenantIntegrationPackage>;
  rollout?: Partial<Omit<PlatformTenantRolloutState, "stage">>;
}

export interface SetPlatformTenantRolloutStageCommand {
  stage: PlatformTenantRolloutStage;
  notes?: string | null;
}

export interface InviteTenantRoleCommand {
  roleCode: string;
  inviteeEmail?: string;
}

export interface AcknowledgeTenantRoleCommand {
  roleCode: string;
}

export interface UpdatePlatformTenantSettingsCommand {
  name?: string;
  enabledModules?: PlatformTenantModule[];
  quotas?: Partial<PlatformTenantQuotaSummary>;
  /** Original values for fields changed in an existing settings form. */
  expectedSettings?: Pick<
    UpdatePlatformTenantSettingsCommand,
    "name" | "enabledModules" | "quotas"
  >;
}

export type PlatformAdminUserRole =
  | "superadmin"
  | "admin"
  | "operator"
  | "viewer";
export type PlatformAdminUserStatus = "active" | "suspended" | "invited";

export interface PlatformAdminUserRecord {
  userId: string;
  readonly canonicalPrincipalId?: string;
  readonly canonicalRealm?: CanonicalIdentityMembershipRecord["realm"];
  email: string;
  displayName: string;
  roleCode: PlatformAdminUserRole;
  status: PlatformAdminUserStatus;
  /** Active Ops job roles held on top of `roleCode`; empty for other accounts. */
  opsJobRoles?: OpsJobRoleAssignment[];
  createdAt: string;
  updatedAt: string;
}

export interface CreatePlatformAdminUserCommand {
  email: string;
  displayName: string;
  roleCode: PlatformAdminUserRole;
  reason: string;
}

export interface UpdatePlatformAdminUserRoleCommand {
  roleCode: PlatformAdminUserRole;
  status?: PlatformAdminUserStatus;
  opsJobRoles?: OpsJobRoleChange;
  reason: string;
}

export type PlatformNoticeSeverity = "info" | "warning" | "critical";
export type PlatformNoticeStatus = "active" | "resolved" | "scheduled";

export interface PlatformNoticeRecord {
  noticeId: string;
  title: string;
  body: string;
  severity: PlatformNoticeSeverity;
  status: PlatformNoticeStatus;
  targetAudience: "all" | "tenants" | "ops" | "drivers";
  scheduledAt: string | null;
  resolvedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePlatformNoticeCommand {
  title: string;
  body: string;
  severity: PlatformNoticeSeverity;
  targetAudience: "all" | "tenants" | "ops" | "drivers";
  scheduledAt?: string | null;
}

export interface PlatformMaintenanceModeRecord {
  enabled: boolean;
  reason: string | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  updatedBy: string | null;
  updatedAt: string;
}

export interface SetPlatformMaintenanceModeCommand {
  enabled: boolean;
  reason?: string | null;
  scheduledStart?: string | null;
  scheduledEnd?: string | null;
}

export const OPERATIONAL_ALERT_KEYS = [
  "dispatch_lag",
  "recording_backlog",
  "driver_state_lag",
  "webhook_failure_burst",
  "eligibility_review_backlog",
  "adapter_degradation",
  "map_provider_outage",
  "map_geofence_denial_burst",
] as const;
export type OperationalAlertKey = (typeof OPERATIONAL_ALERT_KEYS)[number];

export const OPERATIONAL_ALERT_STATES = [
  "healthy",
  "warning",
  "critical",
] as const;
export type OperationalAlertState = (typeof OPERATIONAL_ALERT_STATES)[number];

export const OPERATIONAL_ALERT_ROUTES = ["ops", "platform"] as const;
export type OperationalAlertRoute = (typeof OPERATIONAL_ALERT_ROUTES)[number];

export const OPERATIONAL_ALERT_UNITS = ["count", "minutes", "percent"] as const;
export type OperationalAlertUnit = (typeof OPERATIONAL_ALERT_UNITS)[number];

export interface OperationalAlertThresholds {
  warning: number;
  critical: number;
  unit: OperationalAlertUnit;
}

export interface OperationalAlertRecord {
  key: OperationalAlertKey;
  state: OperationalAlertState;
  measuredValue: number;
  thresholds: OperationalAlertThresholds;
  routes: OperationalAlertRoute[];
  observedAt: string;
}

export interface OperationalDispatchMetrics {
  activeOrders: number;
  queueDepth: number;
  laggedOrders: number;
  redispatchOrders: number;
  exceptionHoldOrders: number;
  dispatchFailedOrders: number;
  oldestReadyOrderLagMinutes: number | null;
}

export interface OperationalRecordingMetrics {
  phoneOrders: number;
  linkedOrders: number;
  pendingOrders: number;
  pendingCallSessions: number;
  missingRecordingLinks: number;
  oldestPendingLagMinutes: number | null;
  linkedRatioPercent: number;
}

export interface OperationalDriverStateMetrics {
  totalDrivers: number;
  availableDrivers: number;
  dispatchEligibleDrivers: number;
  offlineDrivers: number;
  staleLocationDrivers: number;
  missingLocationDrivers: number;
  oldestLocationLagMinutes: number | null;
}

export interface OperationalWebhookMetrics {
  totalEndpoints: number;
  activeEndpoints: number;
  disabledEndpoints: number;
  queuedDeliveries: number;
  failedDeliveriesLastHour: number;
  oldestQueuedDeliveryLagMinutes: number | null;
}

export interface OperationalEligibilityMetrics {
  totalReviewQueue: number;
  manualReviewQueue: number;
  manualFallbackQueue: number;
  ineligibleQueue: number;
  recentFailureCount24h: number;
}

export interface OperationalReportingMetrics {
  queuedJobs: number;
  failedJobs: number;
  dispatchRecordingIndexQueuedJobs: number;
}

export interface OperationalAdapterMetrics {
  totalAdapters: number;
  healthyAdapters: number;
  degradedAdapters: number;
  downAdapters: number;
}

export interface OperationalForwarderOpsMetrics {
  totalForwardedOrders: number;
  syncFailedOrders: number;
  acceptPendingOrders: number;
  manualFallbackQueue: number;
  reconciliationQueue: number;
  oldestSyncFailedLagMinutes: number | null;
  oldestAcceptPendingLagMinutes: number | null;
  oldestManualFallbackLagMinutes: number | null;
  oldestReconciliationLagMinutes: number | null;
}

export interface OperationalMapGeofenceMetrics {
  providerHealth: {
    status: GeoProviderOperationalStatus | "unknown";
    provider: string | null;
    mode: string | null;
    failClosed: boolean;
    lastCheckedAt: string | null;
    quota: {
      dailyLimit: number | null;
      minuteLimit: number | null;
      dailyUsed: number | null;
      minuteUsed: number | null;
      usagePercent: number | null;
      status: GeoProviderQuotaStatus;
      warningThresholdPercent: number | null;
      criticalThresholdPercent: number | null;
      policy: "mock_unlimited" | "provider_enforced" | null;
    };
  };
  geo: {
    providerOutageCount: number;
    addressAmbiguityCount: number;
    coordinateLessAttemptCount: number;
    manualOverrideCount: number;
    resolvedAddressCount: number;
    requests: {
      total: number;
      successful: number;
      providerErrorCount: number;
      successRatePercent: number | null;
      byOperation: {
        search: number;
        resolve: number;
        reverse: number;
      };
      byResult: {
        resolved: number;
        manualOverride: number;
        addressAmbiguity: number;
        coordinateLessAttempt: number;
        providerOutage: number;
      };
    };
    latencyMs: {
      count: number;
      average: number | null;
      max: number | null;
      p95: number | null;
    };
  };
  serviceArea: {
    evaluations: number;
    serviceableCount: number;
    manualReviewCount: number;
    policyDenialCount: number;
    outOfAreaCount: number;
    coordinateLessAttemptCount: number;
  };
  governance: {
    geometryMutationCount: number;
    serviceAreaPublishedCount: number;
    serviceAreaRetiredCount: number;
    stopPolicyPublishedCount: number;
    stopPolicyRetiredCount: number;
    manualOverrideCount: number;
  };
  lastEventAt: string | null;
}

export interface OperationalAdapterDetailRecord {
  platformCode: PlatformCode;
  status: AdapterHealthStatus;
  reason: AdapterHealthReason;
  credentialStatus: AdapterCredentialStatus;
  authStatus: AdapterAuthStatus;
  webhookStatus: AdapterWebhookStatus;
  rateLimitStatus: AdapterRateLimitStatus;
  capabilitySummary: ForwarderAdapterCapabilitySummary;
  lastCheckedAt: string;
  lastError: string | null;
  lastWebhookReceivedAt: string | null;
  lastRateLimitAt: string | null;
  lastAuthFailureAt: string | null;
}

export interface OperationalRoleView {
  route: OperationalAlertRoute;
  alertKeys: OperationalAlertKey[];
  focusAreas: Array<
    | "dispatch"
    | "recording"
    | "driver_state"
    | "webhook"
    | "eligibility"
    | "reporting"
    | "adapters"
    | "forwarder_ops"
    | "map_geofence"
  >;
}

export interface OperationalObservabilitySnapshot {
  generatedAt: string;
  alerts: OperationalAlertRecord[];
  dispatch: OperationalDispatchMetrics;
  recording: OperationalRecordingMetrics;
  driverState: OperationalDriverStateMetrics;
  webhook: OperationalWebhookMetrics;
  eligibility: OperationalEligibilityMetrics;
  reporting: OperationalReportingMetrics;
  adapters: OperationalAdapterMetrics;
  forwarderOps: OperationalForwarderOpsMetrics;
  mapGeofence: OperationalMapGeofenceMetrics;
  adapterDetails: OperationalAdapterDetailRecord[];
  phase2SandboxKpiDashboard: SandboxKpiDashboardRecord | null;
  roleViews: OperationalRoleView[];
}

export interface PlatformPricingRuleRecord {
  ruleId: string;
  ruleName: string;
  version: string;
  serviceFeeBps: number;
  reimbursementMode: "platform_funded" | "mixed";
  applicableTo: "all" | string;
  status: "active" | "draft" | "archived";
  effectiveFrom: string;
  effectiveTo: string | null;
  publishedBy: string | null;
  publishedAt: string | null;
  publishReason?: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePlatformPricingRuleCommand {
  ruleName: string;
  version: string;
  serviceFeeBps: number;
  reimbursementMode: "platform_funded" | "mixed";
  applicableTo: "all" | string;
  effectiveFrom?: string | null;
  notes?: string | null;
}

export interface PublishPlatformPricingRuleCommand {
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  publishedBy?: string | null;
  reason: string;
}

export interface SetTenantStatusCommand {
  status: "active" | "paused";
  reason?: string;
}

export interface ProposeActionToolInput {
  resourceKind: string;
  resourceId: string;
  action: string;
  args?: Record<string, unknown>;
}

export interface ActionIntent {
  type: "action_intent";
  tool: string;
  resourceKind: string;
  resourceId: string;
  action: string;
  args: Record<string, unknown>;
  confirmationRequired: boolean;
  mutates: boolean;
}

export * from "./platform-codes";
export * from "./platform-adapter-registry";
export * from "./iam-policy-catalog";
export * from "./ui-runtime";
export * from "./ops-revenue-export";
export * from "./ops-job-roles";
export * from "./phase1-delta-supply-eligibility";
export * from "./phase2-tesla-fsd-sandbox";
export * from "./phase1-p5-s3-multi-taxi";
export * from "./p5-fare-anomaly-admin";
export * from "./unattended-voice";
export * from "./voice-agent-tools";
export * from "./voice-dialogue";
export * from "./voice-callback-operations";
export * from "./system-remediation";
export * from "./remittance-proof";
export * from "./reimbursement-workflow";
export * from "./passenger-push-delivery";
export * from "./partner-passenger-notification";
export * from "./passenger-notification-channel";
export * from "./passenger-app";

export * from "./referral-monthly-ratings";

// ---------------------------------------------------------------------------
// BUREAU-R13 regulatory agency read-only portal
// (docs/02-architecture/bureau-agency-readonly-20261024.md)
// ---------------------------------------------------------------------------

export const REGULATORY_AGENCY_STATUSES = [
  "active",
  "suspended",
  "retired",
] as const;
export type RegulatoryAgencyStatus =
  (typeof REGULATORY_AGENCY_STATUSES)[number];

export const AGENCY_ROLE_CODES = ["agency_viewer", "agency_exporter"] as const;
export type AgencyRoleCode = (typeof AGENCY_ROLE_CODES)[number];

export interface RegulatoryAgencyRecord {
  agencyId: string;
  agencyCode: string;
  displayName: string;
  status: RegulatoryAgencyStatus;
  createdByPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRegulatoryAgencyCommand {
  agencyCode: string;
  displayName: string;
}

export interface UpdateRegulatoryAgencyCommand {
  displayName?: string;
  status?: RegulatoryAgencyStatus;
}

export interface InviteAgencyMemberCommand {
  email: string;
  roleCode: AgencyRoleCode;
  /** Required access expiry (open decision D9: no default or upper bound). */
  accessValidTo: string;
}

export interface UpdateAgencyAccessPeriodCommand {
  accessValidTo: string;
}

export interface AgencyMemberView {
  membershipId: string;
  principalId: string;
  agencyId: string;
  email: string | null;
  displayName: string | null;
  status: CanonicalAccountStatus;
  roleCode: string | null;
  accessValidFrom: string | null;
  accessValidTo: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgencyInvitationView {
  invitationId: string;
  membershipId: string;
  agencyId: string;
  email: string;
  roleCode: string;
  deliveryStatus: CanonicalInvitationDeliveryStatus;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface AgencyInvitationIssued {
  invitation: AgencyInvitationView;
  member: AgencyMemberView;
  /** Only "sent" means the mail transport acknowledged the message. */
  deliveryOutcome: "sent" | "unavailable" | "failed";
}

export const AGENCY_ACCESS_LOG_ACTIONS = [
  "list",
  "detail",
  "report_view",
  "export_preview",
  "export_create",
  "export_status",
  "export_download",
] as const;
export type AgencyAccessLogAction = (typeof AGENCY_ACCESS_LOG_ACTIONS)[number];

export const AGENCY_ACCESS_LOG_RESOURCE_TYPES = [
  "trip_record",
  "operations_summary",
  "monthly_operations_summary",
  "daily_dispatch_record",
  "complaint_monthly_statistics",
  "vehicle_qualification",
  "driver_qualification",
  "trip_record_export",
] as const;
export type AgencyAccessLogResourceType =
  (typeof AGENCY_ACCESS_LOG_RESOURCE_TYPES)[number];

export const AGENCY_ACCESS_LOG_OUTCOMES = [
  "success",
  "denied",
  "error",
] as const;
export type AgencyAccessLogOutcome =
  (typeof AGENCY_ACCESS_LOG_OUTCOMES)[number];

export interface AgencyAccessLogRecord {
  accessId: string;
  occurredAt: string;
  agencyId: string;
  principalId: string;
  membershipId: string;
  sessionId: string | null;
  action: AgencyAccessLogAction;
  resourceType: AgencyAccessLogResourceType;
  routeKey: string;
  resourceId: string | null;
  filter: Record<string, string | number | boolean | null>;
  rowCount: number | null;
  totalCount: number | null;
  outcome: AgencyAccessLogOutcome;
  reasonCode: string | null;
  exportManifestHash: string | null;
  requestId: string | null;
  sourceIpPrefix: string | null;
  userAgentHash: string | null;
}

export interface AgencyAccessLogQuery {
  agencyId?: string;
  principalId?: string;
  action?: AgencyAccessLogAction;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface AgencyPage<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

/** Agency session profile (GET /api/auth/session is the source). */
export interface AgencySessionProfile {
  agencyId: string;
  agencyDisplayName: string | null;
  roleCode: string | null;
  accessValidTo: string | null;
}

export interface AgencyTripRecordQuery {
  month?: string;
  reservedFrom?: string;
  reservedTo?: string;
  plateNo?: string;
  orderNo?: string;
  orderId?: string;
  tripId?: string;
  recordId?: string;
  legalHold?: "all" | "active" | "none";
  page?: number;
  pageSize?: number;
}

/** §4.1 allowlist projection of MultiTaxiTripOperationalAdminView. */
export interface AgencyTripRecordView {
  recordId: string;
  orderId: string;
  tripId: string;
  orderNoMasked: string | null;
  plateNo: string | null;
  plateNoMasked: string | null;
  reservedAt: string;
  pickupAt: string | null;
  dropoffAt: string | null;
  route: {
    routeSummary: string | null;
    source:
      | "driver_gps"
      | "provider_route"
      | "mixed"
      | "pickup_dropoff_summary"
      | "unavailable";
    distanceMeters: number | null;
    durationSeconds: number | null;
  };
  payableFareMinor: number;
  actualFareMinor: number;
  collectedFareMinor: number | null;
  paymentStatus:
    | "not_selected"
    | "authorized"
    | "captured"
    | "failed"
    | "refunded"
    | "manual_recovery"
    | "unknown";
  tollMinor: number | null;
  tollSource: "driver_proof" | "electronic_receipt" | "none" | "unavailable";
  currency: string;
  farePolicyVersion: string;
  chargingMode: "meter" | "platform_quote";
  generatedAt: string;
  retainUntil: string;
  legalHold: { state: "active" | "none" | "unavailable" };
}

export interface AgencyTripExportScope {
  month?: string;
  reservedFrom?: string;
  reservedTo?: string;
  plateNo?: string;
  orderNo?: string;
  orderId?: string;
  tripId?: string;
  recordId?: string;
}

export interface CreateAgencyTripExportJobCommand {
  scope?: AgencyTripExportScope;
  purpose: string;
  idempotencyKey: string;
}

/** §4.2 aggregate figures; `snapshotCoverageRate` is null when no snapshot was expected. */
export interface AgencyOperationsSummaryView {
  from: string;
  to: string;
  businessArea: string | null;
  serviceProductCode: string | null;
  demandRequestCount: number;
  actualDispatchCount: number;
  completedTripCount: number;
  cancelledOrderCount: number;
  averageDispatchableVehicleCount: number | null;
  validSnapshotCount: number;
  expectedSnapshotCount: number;
  snapshotCoverageRate: number | null;
  complaintCount: number;
  complaintsByCategory: Record<string, number>;
  lateArrivalThresholdMinutes?: number;
  onTimeTripCount?: number;
  lateTripCount?: number;
  noShowTripCount?: number;
  punctualityUnknownTripCount?: number;
  monthlySummaries?: AgencyMonthlyOperationsSummaryView[];
  generatedAt: string;
}

export interface AgencyMonthlyOperationsSummaryView extends Omit<
  AgencyOperationsSummaryView,
  "from" | "to" | "monthlySummaries"
> {
  periodMonth: string;
}

/** §4.3 masked projection of DispatchDailyRecord. */
export interface AgencyDailyDispatchRecordView {
  serviceDate: string;
  orderNoMasked: string | null;
  orderSource: string;
  serviceProductCode: string;
  requestedAt: string;
  reservationTime: string | null;
  pickupAddressMasked: string | null;
  dropoffAddressMasked: string | null;
  firstDispatchAt: string | null;
  firstAssignedAt: string | null;
  finalDriverIdMasked: string | null;
  finalPlateNoMasked: string | null;
  etaSecondsAtAssignment: number | null;
  arrivedPickupAt: string | null;
  tripStartedAt: string | null;
  tripCompletedAt: string | null;
  finalStatus: string;
  redispatchCount: number;
  /** Only an allowlisted reason code; free text is withheld (null). */
  cancellationReason: string | null;
  complaintCount: number;
}

export interface AgencyComplaintCounts {
  createdCount: number;
  /** Cases with a case_closed timeline entry in the month. */
  closedCount: number;
  /** SLA due in the month, passed, and not closed (never all historical breaches). */
  overdueCount: number;
}

/** §4.4 / D7: counts only, never case numbers or case detail. */
export interface AgencyComplaintMonthlyStatisticsView {
  periodMonth: string;
  businessArea: string;
  serviceProductCode: string;
  complaintCount: number;
  complaintsByCategory: Record<string, number>;
  lowRatingAuto: AgencyComplaintCounts | null;
  manual: AgencyComplaintCounts | null;
  manualByCategory: Array<AgencyComplaintCounts & { category: string }>;
}

export interface AgencyComplaintMonthlyStatisticsResponse {
  items: AgencyComplaintMonthlyStatisticsView[];
  statisticsAsOf: string | null;
  /** Metrics without an authoritative aggregate; shown as 未提供. */
  unavailableMetrics: string[];
}

export const AGENCY_EXPIRY_STATUSES = [
  "expired",
  "expiring",
  "valid",
  "unavailable",
] as const;
export type AgencyExpiryStatus = (typeof AGENCY_EXPIRY_STATUSES)[number];

/** §4.5 vehicle qualification projection. */
export interface AgencyVehicleQualificationView {
  plateNoMasked: string | null;
  licenseType: string | null;
  operatingArea: string;
  dispatchableFlag: boolean;
  insuranceStatus: "valid" | "expired";
  dispatchEligible: boolean | null;
  dispatchBlockedReasons: string[];
  offboardingStatus: string | null;
  insuranceEndAt: string | null;
  insuranceLifecycleStatus: string | null;
  insuranceExpiryStatus: AgencyExpiryStatus;
  policyNoMasked: string | null;
  /** VehicleRegistryRecord has no periodic inspection date (未提供). */
  inspectionDueAt: null;
  inspectionExpiryStatus: "unavailable";
}

/** §4.5 driver qualification projection. */
export interface AgencyDriverQualificationView {
  driverIdMasked: string | null;
  nameMasked: string | null;
  licensesValid: boolean;
  licenseExpiry: string | null;
  licenseExpiryStatus: AgencyExpiryStatus;
  professionalDriverLicenseExpiry: string | null;
  professionalDriverLicenseExpiryStatus: AgencyExpiryStatus;
  taxiDriverRegistrationExpiry: string | null;
  taxiDriverRegistrationExpiryStatus: AgencyExpiryStatus;
  lifecycleStatus: string;
  dispatchEligible: boolean;
  eligibilityBlockedReasons: string[];
}

export interface AgencyQualificationQuery {
  status?: AgencyExpiryStatus;
  windowDays?: number;
  page?: number;
  pageSize?: number;
}

/** Session issued by POST /api/auth/agency/callback-session. */
export interface AgencyBootstrapSession {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: string;
  identity: IdentityContext;
  agency: { agencyId: string; displayName: string };
  roleCode: string;
  accessValidTo: string;
}

// ---------------------------------------------------------------------------
// FLEET-ONB-003 Fleet staff invitation issue/revoke
// (docs/02-architecture/fleet-staff-onboarding-20261114/01_system_sa_sd.md §1-2, §8)
// ---------------------------------------------------------------------------

export const FLEET_STAFF_ROLE_CODES = [
  "fleet_partner_admin",
  "fleet_partner_ops",
  "fleet_partner_finance",
] as const;
export type FleetStaffRoleCode = (typeof FLEET_STAFF_ROLE_CODES)[number];

export interface InviteFleetStaffCommand {
  entrySlug: string;
  email: string;
  roleCode: FleetStaffRoleCode;
  /** Optional explicit expiry; null/omitted means no expiry (SA/SD §2). */
  validTo?: string | null;
}

export interface FleetStaffMemberView {
  membershipId: string;
  principalId: string;
  fleetPartnerId: string;
  entrySlug: string;
  email: string | null;
  displayName: string | null;
  status: CanonicalAccountStatus;
  roleCode: string | null;
  validTo: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FleetStaffInvitationView {
  invitationId: string;
  membershipId: string;
  fleetPartnerId: string;
  entrySlug: string;
  email: string;
  roleCode: string;
  deliveryStatus: CanonicalInvitationDeliveryStatus;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface FleetStaffInvitationIssued {
  invitation: FleetStaffInvitationView;
  member: FleetStaffMemberView;
  /** Only "sent" means the mail transport acknowledged the message. */
  deliveryOutcome: "sent" | "unavailable" | "failed";
}
