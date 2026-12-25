import type { TenantInvoiceMailView } from "@drts/contracts";
import type {
  OpsRevenueExportDescriptor,
  OpsRevenueExportQuery,
} from "@drts/contracts";
import type {
  VoiceCallbackCreateRequest,
  VoiceContactCorrection,
  VoiceContactRolesView,
  VoiceCallbackCreateResponse,
  VoiceCallbackOperation,
  VoiceCallbackOperationRequest,
  VoiceCallbackOperationResponse,
  VoiceCallbackTaskDetail,
  VoiceCallbackTaskView,
} from "@drts/contracts";
import type {
  CreatePlatformFareVersionCommand,
  UpdatePlatformFareVersionCommand,
  RecordPlatformFareVersionFilingCommand,
  SchedulePlatformFareVersionCommand,
  RetirePlatformFareVersionCommand,
  MultiTaxiFareManagementList,
  MultiTaxiManagedFareVersion,
  MultiTaxiManagedFareWireVersion,
  MultiTaxiFareManagementWireList,
} from "@drts/contracts";
/**
 * @drts/api-client - Shared API client for DRTS client surfaces
 *
 * Provides a typed fetch wrapper around the Phase 1 API.
 * Supports both app-issued Bearer auth and legacy bootstrap header fallback.
 */

import type {
  AcademyCourseDetail,
  AcademyCourseSummary,
  ApiListData,
  AccidentCaseRecord,
  AccidentTimelineEntry,
  AcknowledgeOpsApprovalRequestBreachCommand,
  AddComplaintCaseNoteCommand,
  AddReconciliationIssueCommentCommand,
  ActionReceipt,
  ApproveSandboxControlledEvidenceExportCommand,
  ApproveSandboxLegalHoldReleaseCommand,
  ApplyManualFareOverrideCommand,
  ApproveExceptionOverrideCommand,
  AnnounceCallAgentIdentityCommand,
  ApproveReimbursementBatchCommand,
  AuditLogRecord,
  AssignReconciliationIssueCommand,
  AssignComplaintCaseCommand,
  AttachCallRecordingCommand,
  ApiErrorEnvelope,
  ApiSuccessEnvelope,
  AttendanceRecord,
  BookingRecord,
  TenantBookingListQuery,
  TenantBookingsPageRecord,
  CallbackTaskRecord,
  CallSessionRecord,
  ClockInCommand,
  ClockOutCommand,
  CloseCallSessionCommand,
  ComplaintCaseRecord,
  ComplaintExportViewRecord,
  ComplaintTimelineEntry,
  CompleteCallbackTaskCommand,
  ComputeGeoRouteCommand,
  CreateDriverMasterCommand,
  CreateDriverLeaveCommand,
  CreateDriverFleetAffiliationCommand,
  CreateEvidenceDeletionExceptionCommand,
  CreateEvidenceLegalHoldCommand,
  CreateFleetPartnerCommand,
  ManageFleetHumanRoleCommand,
  FleetHumanRoleRecord,
  InviteFleetStaffCommand,
  FleetStaffInvitationView,
  FleetStaffInvitationIssued,
  FleetStaffMemberView,
  CreateFleetPartnerRevenueShareRuleCommand,
  DriverForwardedOrderAcceptCommand,
  DriverForwardedOrderRejectCommand,
  CreatePartnerChannelEntryCommand,
  CreatePartnerBootstrapSessionCommand,
  IssuePartnerIngressCredentialCommand,
  CreateTenantBootstrapSessionCommand,
  CreateDriverProfileCommand,
  CreateOwnedOrderCommand,
  CreatePublicInfoVersionCommand,
  CreateVehicleContractCommand,
  CreatePlatformAdminUserCommand,
  CreatePlatformNoticeCommand,
  CreatePlatformPricingRuleCommand,
  CreateSubsidyDraftCommand,
  UpdateSubsidyDraftCommand,
  PublishSubsidyRuleCommand,
  SubsidyDraft,
  PublishedSubsidyRule,
  SubsidyRuleRecord,
  CreatePlatformTenantCommand,
  CreateRegulatoryReportJobCommand,
  CreateReportJobCommand,
  CreateTenantBookingCommand,
  CreateCallCenterOrderCommand,
  CreateCallbackTaskCommand,
  CreateComplaintCaseCommand,
  CreateIncidentCommand,
  CreateIncidentFromDispatchExceptionCommand,
  CreateReconciliationIssueCommand,
  CompleteVehicleDebrandingCommand,
  CorrelatedTakeoverCase,
  CreateMaintenanceRecordCommand,
  CreateSandboxLegalHoldCommand,
  CrossAppResourceLink,
  DispatchExclusivityRecord,
  CreateTenantUserCommand,
  CreateTenantWebhookEndpointCommand,
  DeleteTenantWebhookEndpointCommand,
  SendTestWebhookCommand,
  DispatchCandidate,
  DispatchJobRecord,
  DispatchOrderCommand,
  DispatchQueueEntryReadRecord,
  DispatchTraceLogRecord,
  DisableTenantCostCenterCommand,
  DriverAcceptTaskCommand,
  DriverArrivedPickupCommand,
  DriverDeviceProvisioningSession,
  DriverEtaResponse,
  DriverLocationHeartbeatBatchRequest,
  DriverLocationHeartbeatBatchResponse,
  DriverLocationSnapshot,
  DriverDepartTaskCommand,
  DriverFeePlanRecord,
  DriverFleetAffiliationRecord,
  DriverLocationHeartbeatCommand,
  DriverProfileRecord,
  DriverRegistryRecord,
  DriverRejectTaskCommand,
  DriverStartTaskCommand,
  DriverStatementRecord,
  DriverTaskListResponse,
  DriverTaskRecord,
  DriverLeaveQueryFilter,
  DriverLeaveRecord,
  DriverQuizAttemptDetail,
  DriverTrainingRecord,
  UnifiedDriverTaskListResponse,
  UnifiedDriverTaskView,
  EmptyStateEnvelope,
  FleetDriverRosterItem,
  FleetTrainingView,
  FleetPartnerRecord,
  FleetPartnerPortalDashboardRecord,
  FleetPartnerPortalDriverRecord,
  FleetPartnerPortalQualityMetricsRecord,
  FleetPartnerPortalTripRecord,
  FleetPartnerPortalVehicleRecord,
  FleetPartnerRevenueShareRuleRecord,
  DriverOnboardingDeliverySummary,
  DriverSupplyDraft,
  FleetPartnerStatementRecord,
  ConfirmFleetPartnerStatementCommand,
  DisputeFleetPartnerStatementCommand,
  HostVehicleCaseItem,
  HostVehicleEarningsSummary,
  HostVehicleMaintenanceItem,
  HostVehicleSummary,
  HostVehicleTripItem,
  QuizResultRecord,
  QuizSubmissionCommand,
  ReviewDriverLeaveCommand,
  WithdrawDriverLeaveCommand,
  ForwardedDriverActionResponse,
  EvidenceDeletionExceptionRecord,
  EvidenceDiscrepancyCase,
  EvidenceGovernanceCatalog,
  EvidenceLegalHoldRecord,
  EvidenceRetentionFamily,
  EvidenceRetentionPolicyRecord,
  EvidenceSubjectGovernanceRecord,
  FeatureFlag,
  FeatureFlagSummary,
  FilingPackageAccepted,
  FilingPackageDetailRecord,
  FilingPackageListRecord,
  GenerateDriverStatementCommand,
  GeoProviderHealthResponse,
  GeoResolveResponse,
  GeoReverseResponse,
  GeoRouteResponse,
  GeoSearchResponse,
  GenerateFilingPackageCommand,
  GeneratePlacardVersionCommand,
  GenerateTenantInvoiceCommand,
  IncidentRecord,
  IncidentTimelineEntry,
  RecordServiceRecoveryActionCommand,
  ServiceRecoveryActionRecord,
  InitiateVehicleOffboardingCommand,
  InsurancePolicyRecord,
  IssueTenantApiKeyCommand,
  LinkCallOrderCommand,
  MaintenanceRecord,
  MarkReimbursementPaidCommand,
  NotificationRecord,
  OpenCallSessionCommand,
  OperationalObservabilitySnapshot,
  OwnedOrderRecord,
  QueueCheckInCommand,
  QueueCheckOutCommand,
  PartnerChannelEntryRecord,
  ReferralRevenueShareRule,
  PartnerBootstrapSession,
  PartnerEligibilityReviewQueueItem,
  PartnerEligibilityReviewResolution,
  PartnerEligibilityVerificationRecord,
  PartnerIngressCredentialIssued,
  PartnerIngressCredentialRecord,
  PlacardVersionRecord,
  PlatformAdminTenantRecord,
  PlatformAdminUserRecord,
  PlatformEarningsByPlatformResponse,
  PlatformEarningsSummary,
  PlatformMaintenanceModeRecord,
  PlatformNoticeRecord,
  PlatformTenantGovernanceSummaryQuery,
  PlatformTenantGovernanceSummaryResponse,
  PlatformPresenceRecord,
  PlatformPresenceSummary,
  PlatformPricingRuleRecord,
  ProductRuleCatalog,
  PublishServiceAreaBoundaryCommand,
  PublishStopPolicyCommand,
  PublishDriverFeePlanCommand,
  PublishPlacardVersionCommand,
  PublishPlatformPricingRuleCommand,
  PublishPublicInfoVersionCommand,
  PublicInfoVersionRecord,
  QuoteCallEtaCommand,
  RefreshDriverDeviceSessionCommand,
  RejectExclusivityCommand,
  ReimbursementBatchRecord,
  ReconciliationIssueRecord,
  ResourceActionDescriptor,
  RevokePartnerIngressCredentialCommand,
  RegisterDriverDeviceCommand,
  RegulatoryReportFiling,
  ReopenComplaintCaseCommand,
  ReleaseEvidenceLegalHoldCommand,
  ReportJobAccepted,
  ReportJobDetailRecord,
  ReportJobRecord,
  ResolveAddressCommand,
  ResolveReconciliationIssueCommand,
  ResolveComplaintCaseCommand,
  ResolveEvidenceDeletionExceptionCommand,
  ReopenReconciliationIssueCommand,
  RejectExceptionOverrideCommand,
  RequestExceptionOverrideCommand,
  RequestSandboxRegulatorCaseExportCommand,
  RequestSandboxControlledEvidenceExportCommand,
  RequestSandboxLegalHoldReleaseCommand,
  ResolveExceptionHoldCommand,
  ResolvePartnerEligibilityReviewCommand,
  ReverseGeocodeCommand,
  RevokeDriverDeviceBindingCommand,
  RotateTenantApiKeyCommand,
  SetPlatformMaintenanceModeCommand,
  SetPlatformTenantRolloutStageCommand,
  SetPlatformOfflineCommand,
  SetPlatformOnlineCommand,
  AdapterCredentialExpiryWarning,
  PlatformAdapter,
  UpdatePlatformAdapterCommand,
  MarkReimbursementPaidWithProofCommand,
  RemittanceProofPaymentReceipt,
  RemittanceProofReadbackGrant,
  RemittanceProofRecord,
  RequestRemittanceProofReadbackCommand,
  UploadRemittanceProofCommand,
  SettlementMatrixRecord,
  ShiftRecord,
  SearchGeoQuery,
  ServiceAreaAdminMutationResponse,
  ServiceAreaDefinitionsResponse,
  ServiceAreaEvaluationResult,
  ServiceAreaGeoJsonResponse,
  EvaluateServiceAreaCommand,
  TenantAddressRecord,
  TenantAddressExportViewRecord,
  TenantApiKeyRecord,
  SupplyDocumentRecord,
  SupplyReadinessRecord,
  SupplyReviewActionCommand,
  SupplySubmissionRecord,
  SupplySubmissionStatus,
  SupplySubmissionType,
  CreateSupplyRenewalDraftCommand,
  UpdateSupplyRenewalDraftCommand,
  FleetSupplyRenewalTargetsResponse,
  VehicleSupplyDraft,
  TenantApiKeyIssued,
  TenantBillingProfile,
  TenantBootstrapSession,
  TenantBookingApprovalRequestRecord,
  TenantApprovalEvaluationResult,
  TenantApprovalRuleRecord,
  TenantBookingQuotaImpactPreview,
  ApproveTenantBookingApprovalRequestCommand,
  EscalateTenantBookingApprovalRequestCommand,
  EvaluateTenantApprovalRuleCommand,
  ListTenantBookingApprovalRequestsQuery,
  ListOpsPendingApprovalRequestsQuery,
  ListTenantApprovalRulesQuery,
  NudgeOpsApprovalRequestCommand,
  OpsPendingApprovalRequestRecord,
  ReorderTenantApprovalRulesCommand,
  RejectTenantBookingApprovalRequestCommand,
  TenantCostCenterCoverageReport,
  TenantCostCenterRecord,
  TenantCostCenterQuotaSummary,
  TenantDashboardSummary,
  TenantFeatureFlagRecord,
  TenantFeatureFlagVisibilityList,
  TenantIntegrationGovernancePackage,
  TenantIntegrationReadinessSummary,
  TenantInvoiceListData,
  TenantInvoiceRecord,
  TenantNotificationPreferences,
  TenantOrderListQuery,
  TenantPassengerRecord,
  TenantPayableLineItem,
  TenantPayableSummary,
  TenantProgramUsageRecord,
  TenantQuotaLedgerEntry,
  TenantQuotaPolicyRecord,
  TenantQuotaSummary,
  TenantRoleCatalogRecord,
  TenantServiceProgramRecord,
  TenantSlaProfileView,
  TenantUserRoleRecord,
  TenantSessionInventoryRecord,
  RevokeTenantSessionCommand,
  TenantWebhookEndpoint,
  TransferCallToComplaintCommand,
  TransferCallToIncidentCommand,
  EscalateComplaintToIncidentCommand,
  LinkComplaintToIncidentCommand,
  SubmitExclusivityReviewCommand,
  SubmitDriverSosEventCommand,
  SubmitDriverSosEventResult,
  SubmitRegulatoryReportCommand,
  SandboxControlledEvidenceExportRecord,
  SandboxEvidenceManifestView,
  SandboxLegalHoldRecord,
  SandboxRegulatorCaseAccessLogRecord,
  SandboxRegulatorCaseSummary,
  SandboxRegulatorCaseView,
  ApproveExclusivityCommand,
  UpdateDriverMasterLifecycleCommand,
  UpdateDriverWorkStateCommand,
  UpdateDriverProfileCommand,
  UpdateIncidentCommand,
  UpdateMaintenanceRecordCommand,
  UpdateFleetPartnerCommand,
  UpdateFleetPartnerRevenueShareRuleCommand,
  UpdatePlatformAdminUserRoleCommand,
  UpdatePlatformTenantOnboardingCommand,
  UpdatePartnerChannelEntryCommand,
  UpdatePartnerEntryNotificationBindingCommand,
  PartnerEntryNotificationBinding,
  UpdatePlatformTenantSettingsCommand,
  UpdateTenantNotificationsCommand,
  UpdateTenantRoleCommand,
  RecalculateTenantSlaBookingsCommand,
  UpdateTenantSlaProfileCommand,
  UpdateTenantWebhookEndpointCommand,
  UpdateVehicleComplianceCommand,
  UiRefreshMetadata,
  UpsertTenantAddressCommand,
  UpsertTenantApprovalRuleCommand,
  UpsertTenantCostCenterCommand,
  UpsertTenantPassengerCommand,
  UpsertTenantQuotaPolicyCommand,
  VehicleContractRecord,
  VehicleRegistryRecord,
  VerifyPartnerEligibilityCommand,
  WebhookDeliveryRecord,
  CancelOwnedOrderCommand,
  AssignDispatchCommand,
  ReassignDispatchCommand,
  DriverCompleteTaskCommand,
  UpdateTenantBookingCommand,
  ForwardedOrderRecord,
  ForwarderReconciliationIssue,
  InviteTenantRoleCommand,
  AcknowledgeTenantRoleCommand,
  DispatchDailyRecord,
  GenerateResumeAuthorizationDossierCommand,
  RegulatoryComplianceSummaryRecord,
  RegulatoryReportJobDetailRecord,
  RegulatoryReportJobRecord,
  ResumeAuthorizationDossierRecord,
  SixMonthOperationsSummary,
  SandboxExperimentProgramRecord,
  SandboxJurisdictionProfileRecord,
  ApprovedOperatingAreaRecord,
  ApprovedRouteRecord,
  VehicleEnrollmentRecord,
  SafetyOperatorQualificationRecord,
  SuspendSandboxExperimentAuthorizationsCommand,
  ResumeSandboxExperimentAuthorizationsCommand,
  RetireServiceAreaBoundaryCommand,
  RetireStopPolicyCommand,
  CreateSafetyOperatorTripCloseoutCommand,
  CreateServiceAreaBoundaryCommand,
  CreateStopPolicyCommand,
  EndSafetyOperatorShiftCommand,
  SafetyOperatorAssignment,
  SafetyOperatorPreTripChecklist,
  SafetyOperatorQualificationCheckResult,
  SafetyOperatorShift,
  SafetyOperatorShiftStatus,
  SafetyOperatorTakeoverReport,
  SafetyOperatorTripCloseout,
  StartSafetyOperatorShiftCommand,
  SubmitSafetyOperatorPreTripChecklistCommand,
  SubmitSafetyOperatorTakeoverReportCommand,
  SubmitSafetyOperatorTakeoverReportResult,
  UpdateServiceAreaBoundaryCommand,
  UpdateStopPolicyCommand,
  PartnerNotificationDeliveryQuery,
  PartnerNotificationDeliveryRecord,
  PlatformTenantModule,
} from "@drts/contracts";

export interface TenantEnabledModulesPayload {
  tenantId: string;
  enabledModules: PlatformTenantModule[];
}

export interface ApiClientConfig {
  baseUrl: string;
  /** Headers to include in every request (auth identity, tenant context) */
  defaultHeaders?: Record<string, string>;
  /** Request timeout in ms (default: 30000) */
  timeout?: number;
  /** Optional path transform applied before concatenating with baseUrl. */
  pathTransform?: (path: string) => string;
  /** Sends the requests. Default: the global fetch, looked up at each call. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface RequestOptions {
  headers?: Record<string, string> | undefined;
  body?: unknown;
  signal?: AbortSignal | undefined;
  idempotencyKey?: string | undefined;
}

export class ApiClientError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly apiMessage: string;
  readonly details?: Record<string, unknown>;
  readonly retryable: boolean;
  readonly traceId?: string;
  readonly rawBody: string;

  constructor(input: {
    statusCode: number;
    code: string;
    message: string;
    details?: Record<string, unknown>;
    retryable: boolean;
    traceId?: string;
    rawBody: string;
  }) {
    super(`API error ${input.statusCode}: ${input.rawBody}`);
    this.name = "ApiClientError";
    this.statusCode = input.statusCode;
    this.code = input.code;
    this.apiMessage = input.message;
    this.retryable = input.retryable;
    this.rawBody = input.rawBody;
    if (input.details !== undefined) {
      this.details = input.details;
    }
    if (input.traceId !== undefined) {
      this.traceId = input.traceId;
    }
  }
}

/**
 * Filters for the daily dispatch record operational report
 * (`GET /api/reports/daily-dispatch-records`, SD §2.10 / SA §7.7).
 */
export interface DailyDispatchRecordQuery {
  serviceDate?: string;
  serviceDateFrom?: string;
  serviceDateTo?: string;
  orderId?: string;
  orderSource?: string;
  tenantId?: string;
  partnerId?: string;
  serviceProductCode?: string;
  finalStatus?: string;
}

/**
 * Filters for the six-month operations summary preview
 * (`GET /api/reports/operations-summary/preview`, SD §3.5 / SA §7.4).
 */
export interface OperationsSummaryPreviewQuery {
  from?: string;
  to?: string;
  periodMonth?: string;
  periodMonthFrom?: string;
  periodMonthTo?: string;
  businessArea?: string;
  serviceProductCode?: string;
}

export interface DailyDispatchRecordRebuildResult {
  rebuiltCount: number;
  generatedAt: string;
  records: DispatchDailyRecord[];
}

export interface MonthlyOperationsSummaryRebuildResult {
  rebuiltCount: number;
  generatedAt: string;
}

/** Serialize a report filter object into a `?a=b&c=d` query suffix. */
function buildReportQuery(query: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (typeof value === "string" && value.trim()) {
      params.set(key, value.trim());
    }
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

function buildTenantBookingQueryParams(query?: TenantBookingListQuery): string {
  if (!query) {
    return "";
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length > 0) {
        params.set(key, value.join(","));
      }
    } else {
      const strVal = String(value).trim();
      if (strVal) {
        params.set(key, strVal);
      }
    }
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

interface ListEnvelope<T> {
  items: T[];
}

interface TenantUsersListEnvelope extends ListEnvelope<TenantUserRoleRecord> {
  availableActions?: ResourceActionDescriptor[];
  emptyState?: EmptyStateEnvelope;
  refreshMetadata?: UiRefreshMetadata;
  crossAppLinks?: CrossAppResourceLink[];
}

interface TenantFeatureFlagListEnvelope {
  flags: TenantFeatureFlagRecord[];
  generatedAt: string;
  refreshTier: TenantFeatureFlagVisibilityList["refreshTier"];
  availableActions: ResourceActionDescriptor[];
  emptyState?: EmptyStateEnvelope;
  notes: string[];
}

function snakeToCamelCase(key: string): string {
  return key.replace(/_([a-z])/g, (_match, letter: string) =>
    letter.toUpperCase(),
  );
}

function deepToCamelCase(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => deepToCamelCase(item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        snakeToCamelCase(key),
        deepToCamelCase(nestedValue),
      ]),
    );
  }

  return value;
}

export function createIdempotencyKey(prefix?: string): string {
  const token =
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `key-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  return prefix ? `${prefix}-${token}` : token;
}

export function createRequestToken(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }

  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function hasHeader(headers: Record<string, string>, key: string): boolean {
  const target = key.toLowerCase();
  return Object.keys(headers).some((header) => header.toLowerCase() === target);
}

// Fee identifiers are transported as string values because the HTTP serializer
// converts every object key. Decode DTO fields first, then reconstruct the map.
function decodeManagedFareVersion(value: unknown): MultiTaxiManagedFareVersion {
  const wire = deepToCamelCase(value) as MultiTaxiManagedFareWireVersion;
  const { additionalFeeEntries, ...tariff } = wire.tariff;
  return {
    ...wire,
    tariff: {
      ...tariff,
      additionalFees: Object.fromEntries(
        additionalFeeEntries.map(({ key, amount }) => [key, amount]),
      ),
    },
  };
}

function parseApiErrorEnvelope(body: string): ApiErrorEnvelope["error"] | null {
  if (!body.trim()) {
    return null;
  }

  try {
    const parsed = JSON.parse(body) as ApiErrorEnvelope & {
      error: { trace_id?: unknown };
    };
    const traceId =
      typeof parsed?.error?.traceId === "string"
        ? parsed.error.traceId
        : parsed?.error?.trace_id;
    if (
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      parsed.error &&
      typeof parsed.error.code === "string" &&
      typeof parsed.error.message === "string" &&
      typeof parsed.error.retryable === "boolean" &&
      typeof traceId === "string"
    ) {
      // Keep details and business metadata intact; the global exception filter
      // serializes trace_id while existing camelCase callers send traceId.
      return { ...parsed.error, traceId };
    }
  } catch {
    return null;
  }

  return null;
}

function forwardAbortSignal(
  controller: AbortController,
  externalSignal?: AbortSignal,
): () => void {
  if (!externalSignal) {
    return () => {};
  }

  const abortFromExternal = () => {
    if ("reason" in externalSignal && externalSignal.reason !== undefined) {
      controller.abort(externalSignal.reason);
    } else {
      controller.abort();
    }
  };

  if (externalSignal.aborted) {
    abortFromExternal();
    return () => {};
  }

  externalSignal.addEventListener("abort", abortFromExternal, { once: true });
  return () => {
    externalSignal.removeEventListener("abort", abortFromExternal);
  };
}

export class ApiClient {
  readonly baseUrl: string;
  readonly defaultHeaders: Record<string, string>;
  readonly timeout: number;
  readonly pathTransform: ((path: string) => string) | undefined;
  private readonly customFetch: ApiClientConfig["fetch"];

  constructor(config: ApiClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    this.defaultHeaders = {
      "Content-Type": "application/json",
      ...config.defaultHeaders,
    };
    this.timeout = config.timeout ?? 30000;
    this.pathTransform = config.pathTransform;
    this.customFetch = config.fetch;
  }

  private send(url: string, init: RequestInit): Promise<Response> {
    const { customFetch } = this;
    return customFetch ? customFetch(url, init) : fetch(url, init);
  }

  /**
   * Generic GET with envelope unwrapping.
   * Returns the data payload directly (not the envelope).
   */
  async get<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("GET", path, options);
  }

  /**
   * Generic GET preserving the success envelope. Useful for callers that
   * need response metadata such as backend timestamps.
   */
  async getEnvelope<T>(
    path: string,
    options?: RequestOptions,
  ): Promise<ApiSuccessEnvelope<T>> {
    return this.requestEnvelope<T>("GET", path, options);
  }

  /**
   * Generic POST with envelope unwrapping.
   */
  async post<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("POST", path, options);
  }

  /**
   * Generic PATCH with envelope unwrapping.
   */
  async patch<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("PATCH", path, options);
  }

  /**
   * Generic PUT with envelope unwrapping.
   */
  async put<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("PUT", path, options);
  }

  /**
   * Generic DELETE with envelope unwrapping.
   */
  async delete<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>("DELETE", path, options);
  }

  async getListEnvelope<T>(
    path: string,
    options?: RequestOptions,
  ): Promise<ApiSuccessEnvelope<ListEnvelope<T>>> {
    return this.requestEnvelope<ListEnvelope<T>>("GET", path, options);
  }

  /**
   * Generic GET for list routes. Unwraps the success envelope and then
   * tolerates both list shapes the API emits: a bare array payload, and the
   * `toApiListData` payload (`{ items, pageInfo }`). Callers must use this
   * rather than `get<T[]>`, which resolves to the `{ items, pageInfo }` object
   * on any route wrapped with `toApiListData` and breaks on `.map`.
   */
  async getList<T>(path: string, options?: RequestOptions): Promise<T[]> {
    const result = await this.get<T[] | ListEnvelope<T> | null>(path, options);
    if (Array.isArray(result)) {
      return result;
    }
    return result?.items ?? [];
  }

  private async requestEnvelope<T>(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<ApiSuccessEnvelope<T>> {
    const envelope = await this.fetchEnvelope<T>(method, path, options);
    return deepToCamelCase(envelope) as ApiSuccessEnvelope<T>;
  }

  private async request<T>(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<T> {
    const envelope = await this.fetchEnvelope<T>(method, path, options);
    return deepToCamelCase(envelope.data) as T;
  }

  private async fetchEnvelope<T>(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<ApiSuccessEnvelope<T>> {
    const requestPath = this.pathTransform ? this.pathTransform(path) : path;
    const url = `${this.baseUrl}${requestPath}`;
    const controller = new AbortController();
    const detachAbortSignal = forwardAbortSignal(controller, options?.signal);
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const headers = {
        ...this.defaultHeaders,
        ...options?.headers,
      };
      if (!hasHeader(headers, "x-request-id")) {
        headers["X-Request-Id"] = createRequestToken();
      }
      if (options?.idempotencyKey && !hasHeader(headers, "idempotency-key")) {
        headers["Idempotency-Key"] = options.idempotencyKey;
      }

      const init: RequestInit = {
        method,
        headers,
        signal: controller.signal,
      };

      if (options?.body !== undefined) {
        init.body = JSON.stringify(options.body);
      }

      const response = await this.send(url, init);

      if (!response.ok) {
        const errorText = await response.text();
        const apiError = parseApiErrorEnvelope(errorText);
        throw new ApiClientError({
          statusCode: response.status,
          code: apiError?.code ?? `HTTP_${response.status}`,
          message:
            apiError?.message ||
            `API request failed with status ${response.status}`,
          retryable: apiError?.retryable ?? false,
          rawBody: errorText,
          ...(apiError?.details !== undefined
            ? { details: apiError.details }
            : {}),
          ...(apiError?.traceId !== undefined
            ? { traceId: apiError.traceId }
            : {}),
        });
      }

      return (await response.json()) as ApiSuccessEnvelope<T>;
    } finally {
      clearTimeout(timeoutId);
      detachAbortSignal();
    }
  }

  // ── Geo / Service Area ──

  async getGeoProviderHealth(): Promise<GeoProviderHealthResponse> {
    return this.get<GeoProviderHealthResponse>("/api/geo/health");
  }

  async searchGeo(query: SearchGeoQuery): Promise<GeoSearchResponse> {
    const params = new URLSearchParams();
    params.set("q", query.q);
    if (query.near) {
      params.set("nearLat", String(query.near.lat));
      params.set("nearLng", String(query.near.lng));
    }
    if (query.locale) {
      params.set("locale", query.locale);
    }
    if (typeof query.limit === "number") {
      params.set("limit", String(query.limit));
    }
    if (query.surface) {
      params.set("surface", query.surface);
    }
    if (query.requestedByActorId) {
      params.set("requestedByActorId", query.requestedByActorId);
    }
    return this.get<GeoSearchResponse>(`/api/geo/search?${params.toString()}`);
  }

  async resolveGeo(
    command: ResolveAddressCommand,
  ): Promise<GeoResolveResponse> {
    return this.post<GeoResolveResponse>("/api/geo/resolve", { body: command });
  }

  async reverseGeo(
    command: ReverseGeocodeCommand,
  ): Promise<GeoReverseResponse> {
    return this.post<GeoReverseResponse>("/api/geo/reverse", { body: command });
  }

  async computeGeoRoute(
    command: ComputeGeoRouteCommand,
  ): Promise<GeoRouteResponse> {
    return this.post<GeoRouteResponse>("/api/geo/route", { body: command });
  }

  async getServiceAreaDefinitions(): Promise<ServiceAreaDefinitionsResponse> {
    return this.get<ServiceAreaDefinitionsResponse>(
      "/api/service-area/definitions",
    );
  }

  async getServiceAreaGeoJson(): Promise<ServiceAreaGeoJsonResponse> {
    return this.get<ServiceAreaGeoJsonResponse>(
      "/api/service-area/admin/geojson",
    );
  }

  async getOperationalServiceAreaGeoJson(): Promise<ServiceAreaGeoJsonResponse> {
    return this.get<ServiceAreaGeoJsonResponse>("/api/service-area/geojson");
  }

  async evaluateServiceArea(
    command: EvaluateServiceAreaCommand,
  ): Promise<ServiceAreaEvaluationResult> {
    return this.post<ServiceAreaEvaluationResult>(
      "/api/service-area/evaluate",
      {
        body: command,
      },
    );
  }

  async createServiceAreaBoundary(
    command: CreateServiceAreaBoundaryCommand,
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      "/api/service-area/admin/service-areas",
      { body: command },
    );
  }

  async updateServiceAreaBoundary(
    serviceAreaId: string,
    command: UpdateServiceAreaBoundaryCommand,
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/service-areas/${encodeURIComponent(serviceAreaId)}/update`,
      { body: command },
    );
  }

  async submitServiceAreaBoundaryForReview(
    serviceAreaId: string,
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/service-areas/${encodeURIComponent(serviceAreaId)}/submit-review`,
    );
  }

  async publishServiceAreaBoundary(
    serviceAreaId: string,
    command: PublishServiceAreaBoundaryCommand = {},
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/service-areas/${encodeURIComponent(serviceAreaId)}/publish`,
      { body: command },
    );
  }

  async retireServiceAreaBoundary(
    serviceAreaId: string,
    command: RetireServiceAreaBoundaryCommand = {},
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/service-areas/${encodeURIComponent(serviceAreaId)}/retire`,
      { body: command },
    );
  }

  async createStopPolicy(
    command: CreateStopPolicyCommand,
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      "/api/service-area/admin/stop-policies",
      { body: command },
    );
  }

  async updateStopPolicy(
    stopPolicyId: string,
    command: UpdateStopPolicyCommand,
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/stop-policies/${encodeURIComponent(stopPolicyId)}/update`,
      { body: command },
    );
  }

  async submitStopPolicyForReview(
    stopPolicyId: string,
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/stop-policies/${encodeURIComponent(stopPolicyId)}/submit-review`,
    );
  }

  async publishStopPolicy(
    stopPolicyId: string,
    command: PublishStopPolicyCommand = {},
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/stop-policies/${encodeURIComponent(stopPolicyId)}/publish`,
      { body: command },
    );
  }

  async retireStopPolicy(
    stopPolicyId: string,
    command: RetireStopPolicyCommand = {},
  ): Promise<ServiceAreaAdminMutationResponse> {
    return this.post<ServiceAreaAdminMutationResponse>(
      `/api/service-area/admin/stop-policies/${encodeURIComponent(stopPolicyId)}/retire`,
      { body: command },
    );
  }

  // ── Feature Flags ──

  async getFeatureFlags(query?: {
    tenantId?: string;
  }): Promise<FeatureFlagSummary> {
    const searchParams = new URLSearchParams();
    if (query?.tenantId) {
      searchParams.set("tenantId", query.tenantId);
    }
    const qs = searchParams.toString();
    const path = qs ? `/api/admin/flags?${qs}` : "/api/admin/flags";
    return this.get<FeatureFlagSummary>(path);
  }

  async getTenantFeatureFlags(): Promise<TenantFeatureFlagVisibilityList> {
    return this.get<TenantFeatureFlagVisibilityList>(
      "/api/tenant/feature-flags",
    );
  }

  async listTenantFeatureFlags(): Promise<TenantFeatureFlagListEnvelope> {
    const response = await this.getTenantFeatureFlags();
    return {
      flags: response.items.map((flag) => ({
        ...flag,
        rolloutStatus: flag.rolloutState,
      })),
      generatedAt: response.refresh.generatedAt,
      refreshTier: response.refreshTier,
      availableActions: response.availableActions,
      notes: response.notes,
      ...(response.emptyState ? { emptyState: response.emptyState } : {}),
    };
  }

  async getFeatureFlag(key: string): Promise<FeatureFlag> {
    return this.get<FeatureFlag>(`/api/admin/flags/${key}`);
  }

  async updateFeatureFlag(key: string, enabled: boolean): Promise<FeatureFlag> {
    return this.patch<FeatureFlag>(`/api/admin/flags/${key}`, {
      body: { enabled },
    });
  }

  async isFeatureEnabled(key: string): Promise<boolean> {
    const result = await this.get<{ key: string; enabled: boolean }>(
      `/api/admin/flags/${key}/enabled`,
    );
    return result.enabled;
  }

  // ── Identity ──

  async getIdentityContext() {
    return this.get("/api/identity/context");
  }

  async createTenantBootstrapSession(
    command: CreateTenantBootstrapSessionCommand,
  ): Promise<TenantBootstrapSession> {
    return this.post<TenantBootstrapSession>(
      "/api/auth/tenant/bootstrap-session",
      {
        body: command,
      },
    );
  }

  async createPartnerBootstrapSession(
    command: CreatePartnerBootstrapSessionCommand,
  ): Promise<PartnerBootstrapSession> {
    return this.post<PartnerBootstrapSession>(
      "/api/auth/partner/bootstrap-session",
      {
        body: command,
      },
    );
  }

  async listPartnerEntries(): Promise<PartnerChannelEntryRecord[]> {
    return this.getList<PartnerChannelEntryRecord>("/api/partner/entries");
  }

  async getPartnerEntry(entrySlug: string): Promise<PartnerChannelEntryRecord> {
    return this.get<PartnerChannelEntryRecord>(
      `/api/partner/entries/${encodeURIComponent(entrySlug)}`,
    );
  }

  async verifyPartnerEligibility(
    command: VerifyPartnerEligibilityCommand,
  ): Promise<PartnerEligibilityVerificationRecord> {
    return this.post<PartnerEligibilityVerificationRecord>(
      "/api/partner/eligibility/verify",
      {
        body: command,
      },
    );
  }

  async getPartnerEligibilityVerification(
    eligibilityVerificationId: string,
  ): Promise<PartnerEligibilityVerificationRecord> {
    return this.get<PartnerEligibilityVerificationRecord>(
      `/api/partner/eligibility/${encodeURIComponent(eligibilityVerificationId)}`,
    );
  }

  async listPartnerEligibilityReviewQueue(): Promise<
    PartnerEligibilityReviewQueueItem[]
  > {
    return this.getList<PartnerEligibilityReviewQueueItem>(
      "/api/ops/partner/eligibility/reviews",
    );
  }

  async resolvePartnerEligibilityReview(
    command: ResolvePartnerEligibilityReviewCommand,
  ): Promise<PartnerEligibilityReviewResolution> {
    return this.post<PartnerEligibilityReviewResolution>(
      "/api/ops/partner/eligibility/reviews/resolve",
      {
        body: command,
      },
    );
  }

  async listOpsPendingApprovalRequests(
    query: ListOpsPendingApprovalRequestsQuery = {},
  ): Promise<OpsPendingApprovalRequestRecord[]> {
    const params = new URLSearchParams();
    if (query.tenantId) {
      params.set("tenantId", query.tenantId);
    }
    if (query.status) {
      params.set("status", query.status);
    }
    if (query.expiresBefore) {
      params.set("expiresBefore", query.expiresBefore);
    }
    return this.getList<OpsPendingApprovalRequestRecord>(
      `/api/ops/approval-requests${params.size > 0 ? `?${params.toString()}` : ""}`,
    );
  }

  async nudgeOpsApprovalRequest(
    approvalRequestId: string,
    command: NudgeOpsApprovalRequestCommand = {},
  ): Promise<OpsPendingApprovalRequestRecord> {
    return this.post<OpsPendingApprovalRequestRecord>(
      `/api/ops/approval-requests/${encodeURIComponent(approvalRequestId)}/nudge`,
      {
        body: command,
      },
    );
  }

  async acknowledgeOpsBreach(
    approvalRequestId: string,
    command: AcknowledgeOpsApprovalRequestBreachCommand = {},
  ): Promise<OpsPendingApprovalRequestRecord> {
    return this.post<OpsPendingApprovalRequestRecord>(
      `/api/ops/approval-requests/${encodeURIComponent(approvalRequestId)}/acknowledge-breach`,
      {
        body: command,
      },
    );
  }

  async approveOpsApprovalRequest(
    approvalRequestId: string,
    command: ApproveTenantBookingApprovalRequestCommand = {},
  ): Promise<OpsPendingApprovalRequestRecord> {
    return this.post<OpsPendingApprovalRequestRecord>(
      `/api/ops/approval-requests/${encodeURIComponent(approvalRequestId)}/approve`,
      {
        body: command,
      },
    );
  }

  async rejectOpsApprovalRequest(
    approvalRequestId: string,
    command: RejectTenantBookingApprovalRequestCommand,
  ): Promise<OpsPendingApprovalRequestRecord> {
    return this.post<OpsPendingApprovalRequestRecord>(
      `/api/ops/approval-requests/${encodeURIComponent(approvalRequestId)}/reject`,
      {
        body: command,
      },
    );
  }

  async escalateOpsApprovalRequest(
    approvalRequestId: string,
    command: EscalateTenantBookingApprovalRequestCommand = {},
  ): Promise<OpsPendingApprovalRequestRecord> {
    return this.post<OpsPendingApprovalRequestRecord>(
      `/api/ops/approval-requests/${encodeURIComponent(approvalRequestId)}/escalate`,
      {
        body: command,
      },
    );
  }

  // ── Owned Mobility: Orders ──

  async createOrder(
    command: CreateOwnedOrderCommand,
    options?: RequestOptions,
  ) {
    return this.post("/api/orders", {
      ...options,
      body: command,
    });
  }

  async listOrders(): Promise<OwnedOrderRecord[]> {
    return this.getList<OwnedOrderRecord>("/api/orders");
  }

  async getOrder(id: string) {
    return this.get<OwnedOrderRecord>(`/api/orders/${id}`);
  }

  async getDriverTaskOrder(taskId: string): Promise<OwnedOrderRecord> {
    return this.get<OwnedOrderRecord>(
      `/api/driver/tasks/${encodeURIComponent(taskId)}/order`,
    );
  }

  async getOrderDispatchTrace(
    orderId: string,
  ): Promise<DispatchTraceLogRecord[]> {
    return this.getList<DispatchTraceLogRecord>(
      `/api/orders/${encodeURIComponent(orderId)}/dispatch-trace`,
    );
  }

  async cancelOrder(
    id: string,
    command: CancelOwnedOrderCommand,
    options?: RequestOptions,
  ) {
    return this.post(`/api/orders/${id}/cancel`, {
      ...options,
      body: command,
    });
  }

  async updateOrder(
    id: string,
    command: UpdateTenantBookingCommand,
    options?: RequestOptions,
  ) {
    return this.patch(`/api/orders/${id}`, {
      ...options,
      body: command,
    });
  }

  async applyManualFareOverride(
    orderId: string,
    command: ApplyManualFareOverrideCommand,
    options?: RequestOptions,
  ) {
    return this.post<OwnedOrderRecord>(
      `/api/orders/${encodeURIComponent(orderId)}/manual-fare-override`,
      {
        ...options,
        body: command,
      },
    );
  }

  // ── Owned Mobility: Call Center ──

  async createCallCenterOrder(
    command: CreateCallCenterOrderCommand,
    options?: RequestOptions,
  ) {
    return this.post<{
      orderId: string;
      orderSource: string;
      callId: string;
      recordingId: string | null;
      status: string;
    }>("/api/call-center/orders", {
      ...options,
      body: command,
    });
  }

  // ── Owned Mobility: Tenant Bookings ──

  async createTenantBooking(
    command: CreateTenantBookingCommand,
    options?: RequestOptions,
  ) {
    return this.post("/api/tenant/bookings", {
      ...options,
      body: command,
    });
  }

  async listTenantBookings(
    query?: TenantBookingListQuery,
    options?: RequestOptions,
  ): Promise<BookingRecord[]> {
    if (!query) {
      // Legacy callers pass no query: page through all results to prevent silent truncation
      let page = 1;
      const allItems: BookingRecord[] = [];
      while (true) {
        const paged = await this.queryTenantBookings(
          { page, pageSize: 100 },
          options,
        );
        allItems.push(...paged.items);
        if (
          !paged.pagination ||
          page >= paged.pagination.totalPages ||
          paged.items.length === 0
        ) {
          break;
        }
        page += 1;
      }
      return allItems;
    }

    const paged = await this.queryTenantBookings(query, options);
    return paged.items;
  }

  async queryTenantBookings(
    query?: TenantBookingListQuery,
    options?: RequestOptions,
  ): Promise<TenantBookingsPageRecord> {
    const search = buildTenantBookingQueryParams(query);
    return this.request<TenantBookingsPageRecord>(
      "GET",
      `/api/tenant/bookings${search}`,
      options,
    );
  }

  async getTenantBooking(bookingId: string) {
    return this.get(`/api/tenant/bookings/${encodeURIComponent(bookingId)}`);
  }

  async updateTenantBooking(
    bookingId: string,
    command: UpdateTenantBookingCommand,
    options?: RequestOptions,
  ) {
    return this.request(
      "PUT",
      `/api/tenant/bookings/${encodeURIComponent(bookingId)}`,
      {
        ...options,
        body: command,
      },
    );
  }

  async cancelTenantBooking(
    bookingId: string,
    command: CancelOwnedOrderCommand,
    options?: RequestOptions,
  ) {
    return this.post(
      `/api/tenant/bookings/${encodeURIComponent(bookingId)}/cancel`,
      {
        ...options,
        body: command,
      },
    );
  }

  async getTenantDashboardSummary(): Promise<TenantDashboardSummary> {
    return this.get<TenantDashboardSummary>("/api/tenant/dashboard");
  }

  async listTenantOrders(
    query: TenantOrderListQuery = {},
  ): Promise<OwnedOrderRecord[]> {
    const params = new URLSearchParams();
    if (query.from) {
      params.set("from", query.from);
    }
    if (query.to) {
      params.set("to", query.to);
    }
    if (query.serviceProduct) {
      params.set("serviceProduct", query.serviceProduct);
    }
    if (query.status) {
      params.set("status", query.status);
    }
    if (query.costCenterCode) {
      params.set("costCenterCode", query.costCenterCode);
    }
    if (query.tenantServiceProgramId) {
      params.set("tenantServiceProgramId", query.tenantServiceProgramId);
    }
    if (query.riderId) {
      params.set("riderId", query.riderId);
    }
    if (query.sourcePlatform) {
      params.set("sourcePlatform", query.sourcePlatform);
    }
    if (query.invoiceStatus) {
      params.set("invoiceStatus", query.invoiceStatus);
    }

    return this.getList<OwnedOrderRecord>(
      `/api/tenant/orders${params.size > 0 ? `?${params.toString()}` : ""}`,
    );
  }

  async getTenantOrder(orderId: string): Promise<OwnedOrderRecord> {
    return this.get<OwnedOrderRecord>(
      `/api/tenant/orders/${encodeURIComponent(orderId)}`,
    );
  }

  async listTenantTrips(
    query: TenantOrderListQuery = {},
  ): Promise<OwnedOrderRecord[]> {
    const params = new URLSearchParams();
    if (query.from) {
      params.set("from", query.from);
    }
    if (query.to) {
      params.set("to", query.to);
    }
    if (query.serviceProduct) {
      params.set("serviceProduct", query.serviceProduct);
    }
    if (query.status) {
      params.set("status", query.status);
    }
    if (query.costCenterCode) {
      params.set("costCenterCode", query.costCenterCode);
    }
    if (query.tenantServiceProgramId) {
      params.set("tenantServiceProgramId", query.tenantServiceProgramId);
    }
    if (query.riderId) {
      params.set("riderId", query.riderId);
    }
    if (query.sourcePlatform) {
      params.set("sourcePlatform", query.sourcePlatform);
    }
    if (query.invoiceStatus) {
      params.set("invoiceStatus", query.invoiceStatus);
    }

    return this.getList<OwnedOrderRecord>(
      `/api/tenant/trips${params.size > 0 ? `?${params.toString()}` : ""}`,
    );
  }

  async listTenantServicePrograms(): Promise<TenantServiceProgramRecord[]> {
    return this.getList<TenantServiceProgramRecord>(
      "/api/tenant/service-programs",
    );
  }

  async getTenantServiceProgram(
    programId: string,
  ): Promise<TenantServiceProgramRecord> {
    return this.get<TenantServiceProgramRecord>(
      `/api/tenant/service-programs/${encodeURIComponent(programId)}`,
    );
  }

  // ── Owned Mobility: Dispatch ──

  async dispatchOrder(
    orderId: string,
    command?: DispatchOrderCommand,
    options?: RequestOptions,
  ) {
    return this.post(`/api/orders/${encodeURIComponent(orderId)}/dispatch`, {
      ...options,
      body: command ?? { mode: "auto" },
    });
  }

  async redispatchOrder(
    orderId: string,
    reasonCode = "operator_redispatch",
    options?: {
      reasonNote?: string;
      operatorId?: string;
      escalationTarget?: "ops_supervisor" | "dispatch_manager" | null;
      // Optimistic-concurrency guard. The server rejects the call with
      // STALE_REDISPATCH_EVENT when the order has already advanced past this
      // assignment version. Omit to redispatch unconditionally.
      expectedAssignmentVersion?: number | null;
      idempotencyKey?: string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    },
  ) {
    return this.post(`/api/orders/${encodeURIComponent(orderId)}/redispatch`, {
      headers: options?.headers,
      signal: options?.signal,
      idempotencyKey: options?.idempotencyKey,
      body: {
        reasonCode,
        reasonNote: options?.reasonNote,
        operatorId: options?.operatorId,
        escalationTarget: options?.escalationTarget,
        expectedAssignmentVersion: options?.expectedAssignmentVersion,
      },
    });
  }

  async handleDispatchTimeout(
    orderId: string,
    timeoutReasonCode: "acceptance_timeout" | "matching_timeout",
  ) {
    return this.post(`/api/orders/${orderId}/dispatch-timeout`, {
      body: { timeoutReasonCode },
    });
  }

  async resolveNoSupply(
    orderId: string,
    resolution: "retry_dispatch" | "cancel_with_notification",
    operatorId?: string,
  ) {
    return this.post(`/api/orders/${orderId}/resolve-no-supply`, {
      body: { resolution, operatorId },
    });
  }

  async resolveExceptionHold(
    orderId: string,
    command: ResolveExceptionHoldCommand,
  ) {
    return this.post<OwnedOrderRecord>(
      `/api/orders/${encodeURIComponent(orderId)}/resolve-exception-hold`,
      {
        body: command,
      },
    );
  }

  async requestExceptionOverride(
    orderId: string,
    command: RequestExceptionOverrideCommand,
  ) {
    return this.post<OwnedOrderRecord>(
      `/api/orders/${encodeURIComponent(orderId)}/request-override`,
      { body: command },
    );
  }

  async approveExceptionOverride(
    orderId: string,
    command: ApproveExceptionOverrideCommand,
  ) {
    return this.post<OwnedOrderRecord>(
      `/api/orders/${encodeURIComponent(orderId)}/approve-override`,
      { body: command },
    );
  }

  async rejectExceptionOverride(
    orderId: string,
    command: RejectExceptionOverrideCommand,
  ) {
    return this.post<OwnedOrderRecord>(
      `/api/orders/${encodeURIComponent(orderId)}/reject-override`,
      { body: command },
    );
  }

  async listDispatchJobs(filters?: {
    orderId: string;
  }): Promise<DispatchJobRecord[]> {
    const res = await this.get<ListEnvelope<DispatchJobRecord>>(
      `/api/dispatch/tasks${filters ? `?orderId=${encodeURIComponent(filters.orderId)}` : ""}`,
    );
    return res.items ?? [];
  }

  async listDispatchCandidates(
    dispatchJobId: string,
    options?: { includeIneligible?: boolean },
  ): Promise<DispatchCandidate[]> {
    const query = options?.includeIneligible ? "?includeIneligible=true" : "";
    const res = await this.get<ListEnvelope<DispatchCandidate>>(
      `/api/dispatch/tasks/${dispatchJobId}/candidates${query}`,
    );
    return res.items ?? [];
  }

  async assignDispatch(
    command: AssignDispatchCommand,
    options?: RequestOptions,
  ) {
    return this.post("/api/dispatch/assign", { ...options, body: command });
  }

  async reassignDispatch(
    command: ReassignDispatchCommand,
    options?: RequestOptions,
  ) {
    return this.post("/api/dispatch/reassign", { ...options, body: command });
  }

  async listDispatchQueueEntries(): Promise<DispatchQueueEntryReadRecord[]> {
    return this.getList<DispatchQueueEntryReadRecord>("/api/dispatch/queue");
  }

  async getDispatchQueueEntry(
    queueEntryId: string,
  ): Promise<DispatchQueueEntryReadRecord> {
    return this.get<DispatchQueueEntryReadRecord>(
      `/api/dispatch/queue/${encodeURIComponent(queueEntryId)}`,
    );
  }

  async queueCheckIn(command: QueueCheckInCommand) {
    return this.post("/api/dispatch/queue/check-in", { body: command });
  }

  async queueCheckOut(command: QueueCheckOutCommand) {
    return this.post("/api/dispatch/queue/check-out", { body: command });
  }

  // ── Owned Mobility: Driver Tasks ──

  async listDriverTasks(filters?: {
    orderId: string;
  }): Promise<DriverTaskRecord[]> {
    return this.getList<DriverTaskRecord>(
      `/api/driver/tasks${filters ? `?orderId=${encodeURIComponent(filters.orderId)}` : ""}`,
    );
  }

  async listDriverTasksWithMeta(filters?: {
    orderId?: string;
  }): Promise<DriverTaskListResponse> {
    const query = filters?.orderId
      ? `?orderId=${encodeURIComponent(filters.orderId)}`
      : "";
    const payload = await this.get<DriverTaskListResponse | DriverTaskRecord[]>(
      `/api/driver/tasks${query}`,
    );
    return Array.isArray(payload) ? { items: payload } : payload;
  }

  async listUnifiedDriverTasks(filters?: {
    driverId?: string;
  }): Promise<UnifiedDriverTaskView[]> {
    const params = new URLSearchParams();
    if (filters?.driverId) params.set("driverId", filters.driverId);
    const query = params.toString();
    const url = query
      ? `/api/driver/task-views?${query}`
      : "/api/driver/task-views";
    return this.getList<UnifiedDriverTaskView>(url);
  }

  async listUnifiedDriverTasksWithMeta(filters?: {
    driverId?: string;
  }): Promise<UnifiedDriverTaskListResponse> {
    const params = new URLSearchParams();
    if (filters?.driverId) params.set("driverId", filters.driverId);
    const query = params.toString();
    const url = query
      ? `/api/driver/task-views?${query}`
      : "/api/driver/task-views";
    const payload = await this.get<
      UnifiedDriverTaskListResponse | UnifiedDriverTaskView[]
    >(url);
    return Array.isArray(payload) ? { items: payload } : payload;
  }

  async getDriverTask(taskId: string): Promise<DriverTaskRecord> {
    return this.get<DriverTaskRecord>(`/api/driver/tasks/${taskId}`);
  }

  async getUnifiedDriverTask(
    taskId: string,
    filters?: { driverId?: string },
  ): Promise<UnifiedDriverTaskView> {
    const params = new URLSearchParams();
    if (filters?.driverId) params.set("driverId", filters.driverId);
    const query = params.toString();
    const url = query
      ? `/api/driver/task-views/${taskId}?${query}`
      : `/api/driver/task-views/${taskId}`;
    return this.get<UnifiedDriverTaskView>(url);
  }

  async acceptForwardedOrder(
    taskId: string,
    command: DriverForwardedOrderAcceptCommand = {},
  ): Promise<ForwardedDriverActionResponse> {
    return this.post<ForwardedDriverActionResponse>(
      `/api/driver/forwarded-orders/${taskId}/accept`,
      { body: command },
    );
  }

  async rejectForwardedOrder(
    taskId: string,
    command: DriverForwardedOrderRejectCommand = {},
  ): Promise<ForwardedDriverActionResponse> {
    return this.post<ForwardedDriverActionResponse>(
      `/api/driver/forwarded-orders/${taskId}/reject`,
      { body: command },
    );
  }

  async acceptTask(
    taskId: string,
    command: DriverAcceptTaskCommand,
  ): Promise<DriverTaskRecord> {
    return this.post<DriverTaskRecord>(`/api/driver/tasks/${taskId}/accept`, {
      body: command,
    });
  }

  async rejectTask(
    taskId: string,
    command: DriverRejectTaskCommand,
  ): Promise<DriverTaskRecord> {
    return this.post<DriverTaskRecord>(`/api/driver/tasks/${taskId}/reject`, {
      body: command,
    });
  }

  async departTask(
    taskId: string,
    command: DriverDepartTaskCommand,
  ): Promise<DriverTaskRecord> {
    return this.post<DriverTaskRecord>(`/api/driver/tasks/${taskId}/depart`, {
      body: command,
    });
  }

  async arrivedPickupTask(
    taskId: string,
    command: DriverArrivedPickupCommand,
  ): Promise<DriverTaskRecord> {
    return this.post<DriverTaskRecord>(
      `/api/driver/tasks/${taskId}/arrived_pickup`,
      {
        body: command,
      },
    );
  }

  async startTask(
    taskId: string,
    command: DriverStartTaskCommand,
  ): Promise<DriverTaskRecord> {
    return this.post<DriverTaskRecord>(`/api/driver/tasks/${taskId}/start`, {
      body: command,
    });
  }

  async completeTask(
    taskId: string,
    command: DriverCompleteTaskCommand,
    options?: RequestOptions,
  ): Promise<DriverTaskRecord> {
    return this.post<DriverTaskRecord>(`/api/driver/tasks/${taskId}/complete`, {
      body: command,
      ...(options?.headers ? { headers: options.headers } : {}),
    });
  }

  // ── Phase 2: Safety Operator ──

  async checkSafetyOperatorQualification(query: {
    safetyOperatorId: string;
    sandboxProgramId: string;
    vehicleId?: string | null;
    asOf?: string | null;
  }): Promise<SafetyOperatorQualificationCheckResult> {
    const params = new URLSearchParams({
      safetyOperatorId: query.safetyOperatorId,
      sandboxProgramId: query.sandboxProgramId,
    });
    if (query.vehicleId) {
      params.set("vehicleId", query.vehicleId);
    }
    if (query.asOf) {
      params.set("asOf", query.asOf);
    }

    return this.get<SafetyOperatorQualificationCheckResult>(
      `/api/safety-operator/qualification?${params.toString()}`,
    );
  }

  async listSafetyOperatorAssignments(filters?: {
    safetyOperatorId?: string;
    vehicleId?: string;
    status?: string;
  }): Promise<SafetyOperatorAssignment[]> {
    const params = new URLSearchParams();
    if (filters?.safetyOperatorId) {
      params.set("safetyOperatorId", filters.safetyOperatorId);
    }
    if (filters?.vehicleId) {
      params.set("vehicleId", filters.vehicleId);
    }
    if (filters?.status) {
      params.set("status", filters.status);
    }

    const query = params.toString();
    return this.getList<SafetyOperatorAssignment>(
      query
        ? `/api/safety-operator/assignments?${query}`
        : "/api/safety-operator/assignments",
    );
  }

  async listSafetyOperatorShifts(filters?: {
    safetyOperatorId?: string;
    deviceId?: string;
    status?: SafetyOperatorShiftStatus;
  }): Promise<SafetyOperatorShift[]> {
    const params = new URLSearchParams();
    if (filters?.safetyOperatorId) {
      params.set("safetyOperatorId", filters.safetyOperatorId);
    }
    if (filters?.deviceId) {
      params.set("deviceId", filters.deviceId);
    }
    if (filters?.status) {
      params.set("status", filters.status);
    }

    const query = params.toString();
    return this.getList<SafetyOperatorShift>(
      query
        ? `/api/safety-operator/shifts?${query}`
        : "/api/safety-operator/shifts",
    );
  }

  async startSafetyOperatorShift(
    command: StartSafetyOperatorShiftCommand,
  ): Promise<SafetyOperatorShift> {
    return this.post<SafetyOperatorShift>("/api/safety-operator/shifts/start", {
      body: command,
    });
  }

  async endSafetyOperatorShift(
    shiftId: string,
    command: EndSafetyOperatorShiftCommand,
  ): Promise<SafetyOperatorShift> {
    return this.post<SafetyOperatorShift>(
      `/api/safety-operator/shifts/${encodeURIComponent(shiftId)}/end`,
      { body: command },
    );
  }

  async listSafetyOperatorPreTripChecklists(filters?: {
    safetyOperatorId?: string;
    vehicleId?: string;
    shiftId?: string;
  }): Promise<SafetyOperatorPreTripChecklist[]> {
    const params = new URLSearchParams();
    if (filters?.safetyOperatorId) {
      params.set("safetyOperatorId", filters.safetyOperatorId);
    }
    if (filters?.vehicleId) {
      params.set("vehicleId", filters.vehicleId);
    }
    if (filters?.shiftId) {
      params.set("shiftId", filters.shiftId);
    }

    const query = params.toString();
    return this.getList<SafetyOperatorPreTripChecklist>(
      query
        ? `/api/safety-operator/pre-trip-checklists?${query}`
        : "/api/safety-operator/pre-trip-checklists",
    );
  }

  async submitSafetyOperatorPreTripChecklist(
    command: SubmitSafetyOperatorPreTripChecklistCommand,
  ): Promise<SafetyOperatorPreTripChecklist> {
    return this.post<SafetyOperatorPreTripChecklist>(
      "/api/safety-operator/pre-trip-checklists",
      { body: command },
    );
  }

  async listSafetyOperatorTakeoverReports(filters?: {
    safetyOperatorId?: string;
    vehicleId?: string;
    correlationId?: string;
    clientGeneratedReportId?: string;
  }): Promise<SafetyOperatorTakeoverReport[]> {
    const params = new URLSearchParams();
    if (filters?.safetyOperatorId) {
      params.set("safetyOperatorId", filters.safetyOperatorId);
    }
    if (filters?.vehicleId) {
      params.set("vehicleId", filters.vehicleId);
    }
    if (filters?.correlationId) {
      params.set("correlationId", filters.correlationId);
    }
    if (filters?.clientGeneratedReportId) {
      params.set("clientGeneratedReportId", filters.clientGeneratedReportId);
    }

    const query = params.toString();
    return this.getList<SafetyOperatorTakeoverReport>(
      query
        ? `/api/safety-operator/takeover-reports?${query}`
        : "/api/safety-operator/takeover-reports",
    );
  }

  async submitSafetyOperatorTakeoverReport(
    command: SubmitSafetyOperatorTakeoverReportCommand,
    options?: RequestOptions,
  ): Promise<SubmitSafetyOperatorTakeoverReportResult> {
    return this.post<SubmitSafetyOperatorTakeoverReportResult>(
      "/api/safety-operator/takeover-reports",
      {
        body: command,
        ...(options?.headers ? { headers: options.headers } : {}),
      },
    );
  }

  async listSafetyOperatorTripCloseouts(filters?: {
    safetyOperatorId?: string;
    vehicleId?: string;
    assignmentId?: string;
  }): Promise<SafetyOperatorTripCloseout[]> {
    const params = new URLSearchParams();
    if (filters?.safetyOperatorId) {
      params.set("safetyOperatorId", filters.safetyOperatorId);
    }
    if (filters?.vehicleId) {
      params.set("vehicleId", filters.vehicleId);
    }
    if (filters?.assignmentId) {
      params.set("assignmentId", filters.assignmentId);
    }

    const query = params.toString();
    return this.getList<SafetyOperatorTripCloseout>(
      query
        ? `/api/safety-operator/trip-closeouts?${query}`
        : "/api/safety-operator/trip-closeouts",
    );
  }

  async createSafetyOperatorTripCloseout(
    command: CreateSafetyOperatorTripCloseoutCommand,
  ): Promise<SafetyOperatorTripCloseout> {
    return this.post<SafetyOperatorTripCloseout>(
      "/api/safety-operator/trip-closeouts",
      { body: command },
    );
  }

  // ── Call Center ──

  async listVoiceCallbackScopes() {
    return this.getList<{ resourceScopeId: string; brandId: string }>(
      "/api/voice/callback-scopes",
    );
  }

  async listVoiceCallbackTasks(filters: {
    resourceScopeId: string;
    status?: VoiceCallbackTaskView["status"];
    voiceSessionId?: string;
  }) {
    const query = new URLSearchParams({
      resourceScopeId: filters.resourceScopeId,
    });
    if (filters.status) query.set("status", filters.status);
    if (filters.voiceSessionId)
      query.set("voiceSessionId", filters.voiceSessionId);
    return this.getList<VoiceCallbackTaskView>(`/api/voice/callbacks?${query}`);
  }

  async getVoiceCallbackTask(taskId: string) {
    return this.get<VoiceCallbackTaskDetail>(
      `/api/voice/callbacks/${encodeURIComponent(taskId)}`,
    );
  }

  async getVoiceCallbackCreateReceipt(actionKey: string) {
    return this.get<VoiceCallbackCreateResponse>(
      `/api/voice/callback-receipts?${new URLSearchParams({ actionKey })}`,
    );
  }

  async getVoiceContactRoles(sessionId: string) {
    return this.get<{ contacts: VoiceContactRolesView | null }>(
      `/api/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/contacts`,
    );
  }
  async correctVoiceContact(
    sessionId: string,
    command: VoiceContactCorrection,
  ) {
    return this.post<{
      contacts: VoiceContactRolesView | null;
      confirmationInvalidated: boolean;
    }>(
      `/api/callcenter/voice/sessions/${encodeURIComponent(sessionId)}/contacts`,
      { body: command },
    );
  }

  async createVoiceCallback(
    sessionId: string,
    command: VoiceCallbackCreateRequest,
    idempotencyKey: string,
  ) {
    return this.post<VoiceCallbackCreateResponse>(
      `/api/voice/sessions/${encodeURIComponent(sessionId)}/callbacks`,
      { body: command, idempotencyKey },
    );
  }

  async executeVoiceCallbackCommand(
    taskId: string,
    action: VoiceCallbackOperation,
    command: VoiceCallbackOperationRequest,
    idempotencyKey: string,
  ) {
    const route = action === "attempt" ? "attempts" : action;
    return this.post<VoiceCallbackOperationResponse>(
      `/api/voice/callbacks/${encodeURIComponent(taskId)}/${route}`,
      { body: command, idempotencyKey },
    );
  }

  async listCallSessions(): Promise<CallSessionRecord[]> {
    return this.getList<CallSessionRecord>("/api/callcenter/sessions");
  }

  async openCallSession(command: OpenCallSessionCommand) {
    return this.post<CallSessionRecord>("/api/callcenter/sessions", {
      body: command,
    });
  }

  async getCallSession(id: string) {
    return this.get<CallSessionRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(id)}`,
    );
  }

  async announceCallAgentIdentity(
    callId: string,
    command: AnnounceCallAgentIdentityCommand,
  ) {
    return this.post<CallSessionRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/announce-identity`,
      { body: command },
    );
  }

  async quoteCallEta(callId: string, command: QuoteCallEtaCommand) {
    return this.post<CallSessionRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/eta`,
      { body: command },
    );
  }

  async linkCallOrder(callId: string, command: LinkCallOrderCommand) {
    return this.post<CallSessionRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/link-order`,
      { body: command },
    );
  }

  async attachRecordingCallback(
    callId: string,
    command: AttachCallRecordingCommand,
  ) {
    return this.post<CallSessionRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/recording-callback`,
      { body: command },
    );
  }

  async closeCallSession(id: string, command: CloseCallSessionCommand = {}) {
    return this.post<CallSessionRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(id)}/close`,
      { body: command },
    );
  }

  async listCallbackTasks(): Promise<CallbackTaskRecord[]> {
    return this.getList<CallbackTaskRecord>("/api/callcenter/callbacks");
  }

  async createCallbackTask(callId: string, command: CreateCallbackTaskCommand) {
    return this.post<CallbackTaskRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/callbacks`,
      { body: command },
    );
  }

  async completeCallbackTask(
    callbackTaskId: string,
    command: CompleteCallbackTaskCommand = {},
  ) {
    return this.post<CallbackTaskRecord>(
      `/api/callcenter/callbacks/${encodeURIComponent(callbackTaskId)}/complete`,
      { body: command },
    );
  }

  async claimCallbackTask(
    callbackTaskId: string,
    command: { operatorId: string; expectedVersion?: number },
  ) {
    return this.post<CallbackTaskRecord>(
      `/api/callcenter/callbacks/${encodeURIComponent(callbackTaskId)}/claim`,
      { body: command },
    );
  }

  async recordCallbackAttempt(
    callbackTaskId: string,
    command: {
      operatorId: string;
      outcome: string;
      notes?: string;
      hangupConfirmed?: boolean;
    },
  ) {
    return this.post<CallbackTaskRecord>(
      `/api/callcenter/callbacks/${encodeURIComponent(callbackTaskId)}/attempt`,
      { body: command },
    );
  }

  async cancelCallbackTask(
    callbackTaskId: string,
    command: { reason: string; expectedVersion?: number; operatorId?: string },
  ) {
    return this.post<CallbackTaskRecord>(
      `/api/callcenter/callbacks/${encodeURIComponent(callbackTaskId)}/cancel`,
      { body: command },
    );
  }

  async takeoverAiCallSession(
    callId: string,
    command: { operatorId: string; reason?: string },
  ) {
    return this.post<CallSessionRecord>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/takeover`,
      { body: command },
    );
  }

  async transferCallToComplaint(
    callId: string,
    command: TransferCallToComplaintCommand,
  ) {
    return this.post<{
      session: CallSessionRecord;
      complaintCase: ComplaintCaseRecord;
    }>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/transfer-to-complaint`,
      { body: command },
    );
  }

  async transferCallToIncident(
    callId: string,
    command: TransferCallToIncidentCommand,
  ) {
    return this.post<{
      session: CallSessionRecord;
      incident: IncidentRecord;
    }>(
      `/api/callcenter/sessions/${encodeURIComponent(callId)}/transfer-to-incident`,
      { body: command },
    );
  }

  // ── Complaint ──

  async listComplaints(): Promise<ComplaintCaseRecord[]> {
    return this.getList<ComplaintCaseRecord>("/api/complaints");
  }

  async createComplaint(
    command: CreateComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.post<ComplaintCaseRecord>("/api/complaints", {
      ...options,
      body: command,
    });
  }

  async getComplaint(caseNo: string) {
    return this.get<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}`,
    );
  }

  async getComplaintTimeline(
    caseNo: string,
  ): Promise<ComplaintTimelineEntry[]> {
    return this.getList<ComplaintTimelineEntry>(
      `/api/complaints/${encodeURIComponent(caseNo)}/timeline`,
    );
  }

  async assignComplaint(
    caseNo: string,
    command: AssignComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.post<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/assign`,
      {
        ...options,
        body: command,
      },
    );
  }

  async addComplaintNote(
    caseNo: string,
    command: AddComplaintCaseNoteCommand,
    options?: RequestOptions,
  ) {
    return this.post<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/notes`,
      {
        ...options,
        body: command,
      },
    );
  }

  async getComplaintExportView(
    caseNo: string,
  ): Promise<ComplaintExportViewRecord> {
    return this.get<ComplaintExportViewRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/export`,
    );
  }

  async reopenComplaint(
    caseNo: string,
    command: ReopenComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.post<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/reopen`,
      {
        ...options,
        body: command,
      },
    );
  }

  async resolveComplaint(
    caseNo: string,
    command: ResolveComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.post<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/resolve`,
      {
        ...options,
        body: command,
      },
    );
  }

  async closeComplaint(caseNo: string, command: ResolveComplaintCaseCommand) {
    return this.post<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/close`,
      { body: command },
    );
  }

  async markComplaintSlaBreach(caseNo: string) {
    return this.post<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/sla-breach`,
    );
  }

  async escalateComplaintToIncident(
    caseNo: string,
    command: EscalateComplaintToIncidentCommand,
  ) {
    return this.post<{
      complaintCase: ComplaintCaseRecord;
      incident: IncidentRecord;
    }>(`/api/complaints/${encodeURIComponent(caseNo)}/escalate-to-incident`, {
      body: command,
    });
  }

  async linkComplaintToIncident(
    caseNo: string,
    command: LinkComplaintToIncidentCommand,
  ) {
    return this.post<ComplaintCaseRecord>(
      `/api/complaints/${encodeURIComponent(caseNo)}/link-incident`,
      { body: command },
    );
  }

  private async complaintActionWithReceipt<T>(
    method: string,
    path: string,
    options?: RequestOptions,
  ) {
    const envelope = await this.requestEnvelope<T>(method, path, options);
    const receipt = envelope.meta.actionReceipt;
    if (!receipt?.auditId || !receipt.actionId) {
      const error = new ApiClientError({
        statusCode: 200,
        code: "COMPLAINT_ACTION_COMPLETED_WITHOUT_RECEIPT",
        message:
          "Complaint action completed, but its audit receipt was not returned. Refresh the case before taking another action.",
        retryable: false,
        rawBody: "",
      });
      error.message = error.apiMessage;
      throw error;
    }
    return { data: envelope.data, receipt };
  }

  async createComplaintWithReceipt(
    command: CreateComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      "/api/complaints",
      { ...options, body: command },
    );
  }

  async assignComplaintWithReceipt(
    caseNo: string,
    command: AssignComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/assign`,
      { ...options, body: command },
    );
  }

  async addComplaintNoteWithReceipt(
    caseNo: string,
    command: AddComplaintCaseNoteCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/notes`,
      { ...options, body: command },
    );
  }

  async reopenComplaintWithReceipt(
    caseNo: string,
    command: ReopenComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/reopen`,
      { ...options, body: command },
    );
  }

  async resolveComplaintWithReceipt(
    caseNo: string,
    command: ResolveComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/resolve`,
      { ...options, body: command },
    );
  }

  async closeComplaintWithReceipt(
    caseNo: string,
    command: ResolveComplaintCaseCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/close`,
      { ...options, body: command },
    );
  }

  async escalateComplaintToIncidentWithReceipt(
    caseNo: string,
    command: EscalateComplaintToIncidentCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<{
      complaintCase: ComplaintCaseRecord;
      incident: IncidentRecord;
    }>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/escalate-to-incident`,
      { ...options, body: command },
    );
  }

  async linkComplaintToIncidentWithReceipt(
    caseNo: string,
    command: LinkComplaintToIncidentCommand,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/link-incident`,
      { ...options, body: command },
    );
  }

  async markComplaintSlaBreachWithReceipt(
    caseNo: string,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintCaseRecord>(
      "POST",
      `/api/complaints/${encodeURIComponent(caseNo)}/sla-breach`,
      options,
    );
  }

  async getComplaintExportViewWithReceipt(
    caseNo: string,
    options?: RequestOptions,
  ) {
    return this.complaintActionWithReceipt<ComplaintExportViewRecord>(
      "GET",
      `/api/complaints/${encodeURIComponent(caseNo)}/export?action_receipt=true`,
      options,
    );
  }

  // ── Billing ──

  async getBillingProfile(): Promise<TenantBillingProfile> {
    return this.get<TenantBillingProfile>("/api/tenant/billing/profile");
  }

  async getInvoiceMail(invoiceId: string): Promise<TenantInvoiceMailView> {
    return this.get(
      `/api/tenant/invoices/${encodeURIComponent(invoiceId)}/mail`,
    );
  }

  async sendInvoiceMail(
    invoiceId: string,
    operationKey?: string,
  ): Promise<TenantInvoiceMailView> {
    return this.post(
      `/api/tenant/invoices/${encodeURIComponent(invoiceId)}/mail`,
      { body: {}, ...(operationKey ? { idempotencyKey: operationKey } : {}) },
    );
  }

  async listInvoices(): Promise<TenantInvoiceRecord[]> {
    return this.getList<TenantInvoiceRecord>("/api/tenant/invoices");
  }

  async listInvoicesRuntime(): Promise<TenantInvoiceListData> {
    return this.get<TenantInvoiceListData>("/api/tenant/invoices");
  }

  async generateInvoice(command: GenerateTenantInvoiceCommand) {
    return this.post("/api/tenant/invoices/generate", { body: command });
  }

  async getTenantPayablesSummary(
    periodMonth?: string,
  ): Promise<TenantPayableSummary> {
    const url = periodMonth
      ? `/api/tenant/payables/summary?periodMonth=${encodeURIComponent(periodMonth)}`
      : "/api/tenant/payables/summary";
    return this.get<TenantPayableSummary>(url);
  }

  async listTenantPayableLineItems(
    query: Partial<TenantOrderListQuery> & { periodMonth?: string } = {},
  ): Promise<TenantPayableLineItem[]> {
    const params = new URLSearchParams();
    if (query.periodMonth) {
      params.set("periodMonth", query.periodMonth);
    }
    if (query.serviceProduct) {
      params.set("serviceProduct", query.serviceProduct);
    }
    if (query.costCenterCode) {
      params.set("costCenterCode", query.costCenterCode);
    }
    if (query.tenantServiceProgramId) {
      params.set("tenantServiceProgramId", query.tenantServiceProgramId);
    }
    if (query.riderId) {
      params.set("riderId", query.riderId);
    }
    if (query.invoiceStatus) {
      params.set("invoiceStatus", query.invoiceStatus);
    }

    return this.getList<TenantPayableLineItem>(
      `/api/tenant/payables/line-items${params.size > 0 ? `?${params.toString()}` : ""}`,
    );
  }

  async listTenantStatements(
    periodMonth?: string,
  ): Promise<DriverStatementRecord[]> {
    const url = periodMonth
      ? `/api/tenant/statements?periodMonth=${encodeURIComponent(periodMonth)}`
      : "/api/tenant/statements";
    return this.getList<DriverStatementRecord>(url);
  }

  async listDriverStatements(
    period?: string,
  ): Promise<DriverStatementRecord[]> {
    const url = period
      ? `/api/driver-statements?period=${encodeURIComponent(period)}`
      : "/api/driver-statements";
    return this.getList<DriverStatementRecord>(url);
  }

  async getDriverStatement(
    statementId: string,
  ): Promise<DriverStatementRecord> {
    return this.get<DriverStatementRecord>(
      `/api/driver-statements/${encodeURIComponent(statementId)}`,
    );
  }

  async listDriverFeePlans(): Promise<DriverFeePlanRecord[]> {
    return this.getList<DriverFeePlanRecord>("/api/driver-fee-plans");
  }

  async publishDriverFeePlan(
    command: PublishDriverFeePlanCommand,
    options?: RequestOptions,
  ) {
    return this.post("/api/driver-fee-plans/publish", {
      ...options,
      body: command,
    });
  }

  async generateDriverStatements(
    command: GenerateDriverStatementCommand,
    options?: RequestOptions,
  ) {
    return this.post("/api/driver-statements/generate", {
      ...options,
      body: command,
    });
  }

  async listFleetPartnerStatements(
    fleetPartnerId: string,
    periodMonth?: string,
  ): Promise<FleetPartnerStatementRecord[]> {
    const query = periodMonth
      ? `?periodMonth=${encodeURIComponent(periodMonth)}`
      : "";
    return this.getList<FleetPartnerStatementRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/statements${query}`,
    );
  }

  async listFleetPortalStatements(
    periodMonth?: string,
  ): Promise<FleetPartnerStatementRecord[]> {
    const query = periodMonth
      ? `?periodMonth=${encodeURIComponent(periodMonth)}`
      : "";
    return this.getList<FleetPartnerStatementRecord>(
      `/api/fleet-partner/statements${query}`,
    );
  }

  async confirmFleetPartnerStatement(
    statementId: string,
    command: ConfirmFleetPartnerStatementCommand,
  ): Promise<FleetPartnerStatementRecord> {
    return this.post<FleetPartnerStatementRecord>(
      `/api/fleet-partner/statements/${encodeURIComponent(statementId)}/confirm`,
      { body: command },
    );
  }

  async disputeFleetPartnerStatement(
    statementId: string,
    command: DisputeFleetPartnerStatementCommand,
  ): Promise<FleetPartnerStatementRecord> {
    return this.post<FleetPartnerStatementRecord>(
      `/api/fleet-partner/statements/${encodeURIComponent(statementId)}/dispute`,
      { body: command },
    );
  }

  async listFleetPortalDashboard(
    periodMonth?: string,
  ): Promise<FleetPartnerPortalDashboardRecord> {
    const query = periodMonth
      ? `?periodMonth=${encodeURIComponent(periodMonth)}`
      : "";
    return this.get<FleetPartnerPortalDashboardRecord>(
      `/api/fleet-partner/dashboard${query}`,
    );
  }

  async listFleetPortalDrivers(): Promise<FleetPartnerPortalDriverRecord[]> {
    return this.getList<FleetPartnerPortalDriverRecord>(
      "/api/fleet-partner/drivers",
    );
  }

  async listFleetPortalVehicles(): Promise<FleetPartnerPortalVehicleRecord[]> {
    return this.getList<FleetPartnerPortalVehicleRecord>(
      "/api/fleet-partner/vehicles",
    );
  }

  async listFleetPortalSupplySubmissions(filters?: {
    status?: SupplySubmissionStatus;
    submissionType?: SupplySubmissionType;
    subjectDriverId?: string;
    subjectVehicleId?: string;
  }): Promise<
    {
      submission: SupplySubmissionRecord;
      driverDraft: DriverSupplyDraft | null;
      vehicleDraft: VehicleSupplyDraft | null;
      documents: SupplyDocumentRecord[];
      reviewEvents: {
        eventId: string;
        submissionId: string;
        eventType: string;
        actorId: string;
        actorType: string;
        reasonCode: string | null;
        comment: string | null;
        createdAt: string;
      }[];
    }[]
  > {
    const params = new URLSearchParams();
    if (filters?.status) params.set("status", filters.status);
    if (filters?.submissionType) {
      params.set("submissionType", filters.submissionType);
    }
    if (filters?.subjectDriverId) {
      params.set("subjectDriverId", filters.subjectDriverId);
    }
    if (filters?.subjectVehicleId) {
      params.set("subjectVehicleId", filters.subjectVehicleId);
    }
    const query = params.toString();
    return this.getList(
      query
        ? `/api/fleet-partner/supply-submissions?${query}`
        : "/api/fleet-partner/supply-submissions",
    );
  }

  async getFleetPortalSupplySubmission(submissionId: string): Promise<{
    submission: SupplySubmissionRecord;
    driverDraft: DriverSupplyDraft | null;
    vehicleDraft: VehicleSupplyDraft | null;
    documents: SupplyDocumentRecord[];
    reviewEvents: {
      eventId: string;
      submissionId: string;
      eventType: string;
      actorId: string;
      actorType: string;
      reasonCode: string | null;
      comment: string | null;
      createdAt: string;
    }[];
  }> {
    return this.get(
      `/api/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}`,
    );
  }

  async listFleetPortalSupplyRenewalTargets(): Promise<FleetSupplyRenewalTargetsResponse> {
    return this.get<FleetSupplyRenewalTargetsResponse>(
      "/api/fleet-partner/supply-renewals/targets",
    );
  }

  async createFleetPortalSupplyRenewalDraft(
    command: CreateSupplyRenewalDraftCommand,
  ): Promise<{
    submission: SupplySubmissionRecord;
    driverDraft: DriverSupplyDraft | null;
    vehicleDraft: VehicleSupplyDraft | null;
    documents: SupplyDocumentRecord[];
  }> {
    return this.post("/api/fleet-partner/supply-submissions/renewals", {
      body: command,
    });
  }

  async updateFleetPortalSupplyRenewalDraft(
    submissionId: string,
    command: UpdateSupplyRenewalDraftCommand,
  ): Promise<{
    submission: SupplySubmissionRecord;
    driverDraft: DriverSupplyDraft | null;
    vehicleDraft: VehicleSupplyDraft | null;
    documents: SupplyDocumentRecord[];
  }> {
    return this.put(
      `/api/fleet-partner/supply-submissions/${encodeURIComponent(submissionId)}/renewal`,
      {
        body: command,
      },
    );
  }

  async listAdminSupplyReviewSubmissions(): Promise<SupplySubmissionRecord[]> {
    return this.getList<SupplySubmissionRecord>(
      "/api/admin/supply-review/submissions",
    );
  }

  async getAdminSupplyReviewSubmission(submissionId: string): Promise<
    {
      submission: SupplySubmissionRecord;
      driverDraft: DriverSupplyDraft | null;
      vehicleDraft: VehicleSupplyDraft | null;
      documents: SupplyDocumentRecord[];
      onboardingNotifications?: DriverOnboardingDeliverySummary[];
    } & SupplySubmissionRecord
  > {
    return this.get(
      `/api/admin/supply-review/submissions/${encodeURIComponent(submissionId)}`,
    );
  }

  async startAdminSupplyReview(
    submissionId: string,
    command: SupplyReviewActionCommand,
  ): Promise<SupplySubmissionRecord> {
    return this.post<SupplySubmissionRecord>(
      `/api/admin/supply-review/submissions/${encodeURIComponent(submissionId)}/start`,
      { body: command },
    );
  }

  async requestAdminSupplyRevision(
    submissionId: string,
    command: SupplyReviewActionCommand,
  ): Promise<SupplySubmissionRecord> {
    return this.post<SupplySubmissionRecord>(
      `/api/admin/supply-review/submissions/${encodeURIComponent(submissionId)}/request-revision`,
      { body: command },
    );
  }

  async approveAdminSupplySubmission(
    submissionId: string,
    command: SupplyReviewActionCommand,
  ): Promise<SupplySubmissionRecord> {
    return this.post<SupplySubmissionRecord>(
      `/api/admin/supply-review/submissions/${encodeURIComponent(submissionId)}/approve`,
      { body: command },
    );
  }

  async rejectAdminSupplySubmission(
    submissionId: string,
    command: SupplyReviewActionCommand,
  ): Promise<SupplySubmissionRecord> {
    return this.post<SupplySubmissionRecord>(
      `/api/admin/supply-review/submissions/${encodeURIComponent(submissionId)}/reject`,
      { body: command },
    );
  }

  async listFleetPortalReadiness(): Promise<SupplyReadinessRecord[]> {
    return this.getList<SupplyReadinessRecord>("/api/fleet-partner/readiness");
  }

  async listFleetPortalTrips(
    periodMonth?: string,
  ): Promise<FleetPartnerPortalTripRecord[]> {
    const query = periodMonth
      ? `?periodMonth=${encodeURIComponent(periodMonth)}`
      : "";
    return this.getList<FleetPartnerPortalTripRecord>(
      `/api/fleet-partner/trips${query}`,
    );
  }

  async getFleetPortalQualityMetrics(
    periodMonth?: string,
  ): Promise<FleetPartnerPortalQualityMetricsRecord> {
    const query = periodMonth
      ? `?periodMonth=${encodeURIComponent(periodMonth)}`
      : "";
    return this.get<FleetPartnerPortalQualityMetricsRecord>(
      `/api/fleet-partner/quality-metrics${query}`,
    );
  }

  async listReimbursementBatches(filters?: {
    status?: ReimbursementBatchRecord["status"];
    periodMonth?: string;
    driverId?: string;
    statementId?: string;
  }): Promise<ReimbursementBatchRecord[]> {
    const params = new URLSearchParams();
    if (filters?.status) params.set("status", filters.status);
    if (filters?.periodMonth) params.set("periodMonth", filters.periodMonth);
    if (filters?.driverId) params.set("driverId", filters.driverId);
    if (filters?.statementId) params.set("statementId", filters.statementId);
    const query = params.toString();
    const url = query ? `/api/reimbursements?${query}` : "/api/reimbursements";
    return this.getList<ReimbursementBatchRecord>(url);
  }

  async approveReimbursementBatch(
    batchId: string,
    command: ApproveReimbursementBatchCommand,
    options?: RequestOptions,
  ): Promise<ReimbursementBatchRecord> {
    return this.post<ReimbursementBatchRecord>(
      `/api/reimbursements/${encodeURIComponent(batchId)}/approve`,
      {
        ...options,
        body: command,
      },
    );
  }

  async markReimbursementPaid(
    batchId: string,
    command: MarkReimbursementPaidCommand,
    options?: RequestOptions,
  ): Promise<ReimbursementBatchRecord> {
    return this.post<ReimbursementBatchRecord>(
      `/api/reimbursements/${encodeURIComponent(batchId)}/pay`,
      {
        ...options,
        body: command,
      },
    );
  }

  // ── Remittance Proof (SR-RECOVERY-CONTRACTS-20260911) ──

  async uploadRemittanceProof(
    command: UploadRemittanceProofCommand,
    options?: RequestOptions,
  ): Promise<RemittanceProofRecord> {
    return this.post<RemittanceProofRecord>("/api/reimbursements/proofs", {
      ...options,
      body: command,
    });
  }

  async getReimbursementProof(
    batchId: string,
    options?: RequestOptions,
  ): Promise<RemittanceProofRecord | null> {
    return this.get<RemittanceProofRecord | null>(
      `/api/reimbursements/${encodeURIComponent(batchId)}/proof`,
      options,
    );
  }

  async scanRemittanceProof(
    proofId: string,
    options?: RequestOptions,
  ): Promise<RemittanceProofRecord> {
    return this.post<RemittanceProofRecord>(
      `/api/reimbursements/proofs/${encodeURIComponent(proofId)}/scan`,
      options,
    );
  }

  /** Fetch bytes through the configured API/BFF, never resolve a grant on the UI origin. */
  async downloadRemittanceProof(
    grant: RemittanceProofReadbackGrant,
    options?: RequestOptions,
  ): Promise<Blob> {
    const reference = new URL(grant.readbackUrl, "https://proof.invalid");
    const expectedPath = `/api/reimbursements/proof-downloads/remittance-proof/${encodeURIComponent(grant.proofId)}`;
    if (
      reference.origin !== "https://proof.invalid" ||
      reference.pathname !== expectedPath ||
      reference.hash ||
      !grant.readbackUrl.startsWith(`${expectedPath}?`)
    ) {
      throw new Error("Invalid proof readback path.");
    }
    const path = `${reference.pathname}${reference.search}`;
    const requestPath = this.pathTransform ? this.pathTransform(path) : path;
    const controller = new AbortController();
    const detachAbortSignal = forwardAbortSignal(controller, options?.signal);
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await this.send(`${this.baseUrl}${requestPath}`, {
        method: "GET",
        cache: "no-store",
        redirect: "error",
        headers: {
          ...this.defaultHeaders,
          ...options?.headers,
          "X-Request-Id": createRequestToken(),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.text();
        const error = parseApiErrorEnvelope(body);
        throw new ApiClientError({
          statusCode: response.status,
          code: error?.code ?? `HTTP_${response.status}`,
          message: error?.message ?? "Proof download failed.",
          retryable: error?.retryable ?? false,
          rawBody: body,
        });
      }
      const content = await response.blob();
      if (
        !["application/pdf", "image/png", "image/jpeg", "image/webp"].includes(
          content.type,
        ) ||
        content.size === 0 ||
        content.size > 10 * 1024 * 1024
      ) {
        throw new Error("Invalid proof download content.");
      }
      return content;
    } finally {
      clearTimeout(timeoutId);
      detachAbortSignal();
    }
  }

  async getRemittanceProof(
    proofId: string,
    options?: RequestOptions,
  ): Promise<RemittanceProofRecord> {
    return this.get<RemittanceProofRecord>(
      `/api/reimbursements/proofs/${encodeURIComponent(proofId)}`,
      options,
    );
  }

  async requestRemittanceProofReadback(
    command: RequestRemittanceProofReadbackCommand,
    options?: RequestOptions,
  ): Promise<RemittanceProofReadbackGrant> {
    return this.post<RemittanceProofReadbackGrant>(
      `/api/reimbursements/proofs/${encodeURIComponent(command.proofId)}/readback`,
      options,
    );
  }

  async markReimbursementPaidWithProof(
    command: MarkReimbursementPaidWithProofCommand,
    options?: RequestOptions,
  ): Promise<RemittanceProofPaymentReceipt> {
    return this.post<RemittanceProofPaymentReceipt>(
      `/api/reimbursements/${encodeURIComponent(command.batchId)}/pay-with-proof`,
      {
        ...options,
        body: command,
      },
    );
  }

  async listReconciliationIssues(filters?: {
    status?: ReconciliationIssueRecord["status"];
    issueType?: ReconciliationIssueRecord["issueType"];
    channelKey?: string;
  }): Promise<ReconciliationIssueRecord[]> {
    const params = new URLSearchParams();
    if (filters?.status) params.set("status", filters.status);
    if (filters?.issueType) params.set("issueType", filters.issueType);
    if (filters?.channelKey) params.set("channelKey", filters.channelKey);
    const query = params.toString();
    const url = query
      ? `/api/settlement/reconciliation-issues?${query}`
      : "/api/settlement/reconciliation-issues";
    return this.getList<ReconciliationIssueRecord>(url);
  }

  async createReconciliationIssue(
    command: CreateReconciliationIssueCommand,
  ): Promise<ReconciliationIssueRecord> {
    return this.post<ReconciliationIssueRecord>(
      "/api/settlement/reconciliation-issues",
      { body: command },
    );
  }

  async assignReconciliationIssue(
    issueId: string,
    command: AssignReconciliationIssueCommand,
  ): Promise<ReconciliationIssueRecord> {
    return this.post<ReconciliationIssueRecord>(
      `/api/settlement/reconciliation-issues/${encodeURIComponent(issueId)}/assign`,
      { body: command },
    );
  }

  async addReconciliationIssueComment(
    issueId: string,
    command: AddReconciliationIssueCommentCommand,
  ): Promise<ReconciliationIssueRecord> {
    return this.post<ReconciliationIssueRecord>(
      `/api/settlement/reconciliation-issues/${encodeURIComponent(issueId)}/comment`,
      { body: command },
    );
  }

  async resolveReconciliationIssue(
    issueId: string,
    command: ResolveReconciliationIssueCommand,
  ): Promise<ReconciliationIssueRecord> {
    return this.post<ReconciliationIssueRecord>(
      `/api/settlement/reconciliation-issues/${encodeURIComponent(issueId)}/resolve`,
      { body: command },
    );
  }

  async reopenReconciliationIssue(
    issueId: string,
    command: ReopenReconciliationIssueCommand,
  ): Promise<ReconciliationIssueRecord> {
    return this.post<ReconciliationIssueRecord>(
      `/api/settlement/reconciliation-issues/${encodeURIComponent(issueId)}/reopen`,
      { body: command },
    );
  }

  // ── Platform Presence ──

  async getPlatformPresence(filters?: {
    driverId?: string;
  }): Promise<PlatformPresenceSummary> {
    const params = new URLSearchParams();
    if (filters?.driverId) params.set("driverId", filters.driverId);
    const query = params.toString();
    const url = query
      ? `/api/platform-presence?${query}`
      : "/api/platform-presence";
    return this.get<PlatformPresenceSummary>(url);
  }

  async setPlatformOnline(
    command: SetPlatformOnlineCommand,
    filters?: { driverId?: string },
  ): Promise<PlatformPresenceRecord> {
    const params = new URLSearchParams();
    if (filters?.driverId) params.set("driverId", filters.driverId);
    const query = params.toString();
    const url = query
      ? `/api/platform-presence/online?${query}`
      : "/api/platform-presence/online";
    return this.post<PlatformPresenceRecord>(url, {
      body: command,
    });
  }

  async setPlatformOffline(
    command: SetPlatformOfflineCommand,
    filters?: { driverId?: string },
  ): Promise<PlatformPresenceRecord> {
    const params = new URLSearchParams();
    if (filters?.driverId) params.set("driverId", filters.driverId);
    const query = params.toString();
    const url = query
      ? `/api/platform-presence/offline?${query}`
      : "/api/platform-presence/offline";
    return this.post<PlatformPresenceRecord>(url, {
      body: command,
    });
  }

  // ── Platform Earnings ──

  async getPlatformEarningsSummary(): Promise<
    PlatformEarningsSummary & { refresh?: UiRefreshMetadata }
  > {
    return this.get<PlatformEarningsSummary & { refresh?: UiRefreshMetadata }>(
      "/api/platform-earnings/summary",
    );
  }

  async getPlatformEarningsByPlatform(
    period?: string,
  ): Promise<
    PlatformEarningsByPlatformResponse & { refresh?: UiRefreshMetadata }
  > {
    const url = period
      ? `/api/platform-earnings/by-platform?period=${encodeURIComponent(period)}`
      : "/api/platform-earnings/by-platform";
    return this.get<
      PlatformEarningsByPlatformResponse & { refresh?: UiRefreshMetadata }
    >(url);
  }

  // ── Reporting & Filing ──

  async getOpsRevenueExportDescriptor(): Promise<OpsRevenueExportDescriptor> {
    return this.get<OpsRevenueExportDescriptor>(
      "/api/ops/revenue/export/descriptor",
    );
  }

  async downloadOpsRevenueExport(query: OpsRevenueExportQuery): Promise<Blob> {
    const params = new URLSearchParams({
      period: query.period,
      serviceBucket: query.serviceBucket,
      vehicleId: query.vehicleId,
      referenceMs: String(query.referenceMs),
      startMs: String(query.startMs),
      endMs: String(query.endMs),
      snapshot: query.snapshot,
    });
    const path = `/api/ops/revenue/export?${params}`;
    const requestPath = this.pathTransform ? this.pathTransform(path) : path;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    try {
      const response = await this.send(`${this.baseUrl}${requestPath}`, {
        method: "GET",
        cache: "no-store",
        redirect: "error",
        headers: {
          ...this.defaultHeaders,
          Accept: "text/csv",
          "X-Request-Id": createRequestToken(),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.text();
        const error = parseApiErrorEnvelope(body);
        throw new ApiClientError({
          statusCode: response.status,
          code: error?.code ?? `HTTP_${response.status}`,
          message: error?.message ?? "Revenue download failed.",
          retryable: error?.retryable ?? false,
          rawBody: body,
        });
      }
      const content = await response.blob();
      if (content.size === 0 || content.type.split(";")[0] !== "text/csv") {
        throw new Error("Invalid revenue download.");
      }
      return content;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async createReportJob(
    command: CreateReportJobCommand,
    options?: RequestOptions,
  ): Promise<ReportJobAccepted> {
    return this.post<ReportJobAccepted>("/api/reports/jobs", {
      ...options,
      body: command,
    });
  }

  async listReportJobs(): Promise<ReportJobRecord[]> {
    return this.getList<ReportJobRecord>("/api/reports/jobs");
  }

  async getReportJob(jobId: string): Promise<ReportJobDetailRecord> {
    return this.get<ReportJobDetailRecord>(`/api/reports/${jobId}`);
  }

  async createTenantReportJob(
    command: CreateReportJobCommand,
    options?: RequestOptions,
  ): Promise<ReportJobAccepted> {
    return this.post<ReportJobAccepted>("/api/tenant/reports/jobs", {
      ...options,
      body: command,
    });
  }

  async listTenantReportJobs(): Promise<ReportJobRecord[]> {
    return this.getList<ReportJobRecord>("/api/tenant/reports/jobs");
  }

  async getTenantReportJob(jobId: string): Promise<ReportJobDetailRecord> {
    return this.get<ReportJobDetailRecord>(
      `/api/tenant/reports/${encodeURIComponent(jobId)}`,
    );
  }

  async createRegulatoryReportJob(
    command: CreateRegulatoryReportJobCommand,
    options?: RequestOptions,
  ): Promise<ReportJobAccepted> {
    return this.post<ReportJobAccepted>("/api/regulatory/reports/jobs", {
      ...options,
      body: command,
    });
  }

  async listRegulatoryReportJobs(): Promise<RegulatoryReportJobRecord[]> {
    return this.getList<RegulatoryReportJobRecord>(
      "/api/regulatory/reports/jobs",
    );
  }

  async getRegulatoryReportJob(
    jobId: string,
  ): Promise<RegulatoryReportJobDetailRecord> {
    return this.get<RegulatoryReportJobDetailRecord>(
      `/api/regulatory/reports/jobs/${encodeURIComponent(jobId)}`,
    );
  }

  async generateFilingPackage(
    command: GenerateFilingPackageCommand,
    options?: RequestOptions,
  ): Promise<FilingPackageAccepted> {
    return this.post<FilingPackageAccepted>("/api/filing-packages/generate", {
      ...options,
      body: command,
    });
  }

  async listFilingPackages(): Promise<FilingPackageListRecord[]> {
    return this.getList<FilingPackageListRecord>("/api/filing-packages");
  }

  async getFilingPackage(
    packageId: string,
  ): Promise<FilingPackageDetailRecord> {
    return this.get<FilingPackageDetailRecord>(
      `/api/filing-packages/${packageId}`,
    );
  }

  // ── Operational reports (Phase 1 delta SD §2.10 / §3.5) ──

  async listDailyDispatchRecords(
    query: DailyDispatchRecordQuery = {},
  ): Promise<DispatchDailyRecord[]> {
    const suffix = buildReportQuery(
      query as Record<string, string | undefined>,
    );
    return this.getList<DispatchDailyRecord>(
      `/api/reports/daily-dispatch-records${suffix}`,
    );
  }

  async rebuildDailyDispatchRecords(
    query: DailyDispatchRecordQuery = {},
  ): Promise<DailyDispatchRecordRebuildResult> {
    return this.post<DailyDispatchRecordRebuildResult>(
      "/api/reports/daily-dispatch-records/rebuild",
      { body: query },
    );
  }

  async previewSixMonthOperationsSummary(
    query: OperationsSummaryPreviewQuery = {},
  ): Promise<SixMonthOperationsSummary[]> {
    const suffix = buildReportQuery(
      query as Record<string, string | undefined>,
    );
    return this.getList<SixMonthOperationsSummary>(
      `/api/reports/operations-summary/preview${suffix}`,
    );
  }

  async rebuildMonthlyOperationsSummaries(
    query: OperationsSummaryPreviewQuery = {},
  ): Promise<MonthlyOperationsSummaryRebuildResult> {
    return this.post<MonthlyOperationsSummaryRebuildResult>(
      "/api/reports/monthly-operations-summaries/rebuild",
      { body: query },
    );
  }

  // ── Tenant Partner ──

  async listPassengers(): Promise<TenantPassengerRecord[]> {
    return this.getList<TenantPassengerRecord>("/api/tenant/passengers");
  }

  async upsertPassenger(command: UpsertTenantPassengerCommand) {
    return this.post("/api/tenant/passengers", { body: command });
  }

  async listAddresses(): Promise<TenantAddressRecord[]> {
    return this.getList<TenantAddressRecord>("/api/tenant/addresses");
  }

  async listCostCenters(options?: {
    activeOnly?: boolean;
    ownerUserId?: string;
    search?: string;
  }): Promise<TenantCostCenterRecord[]> {
    const params = new URLSearchParams();
    if (options?.activeOnly) {
      params.set("activeOnly", "true");
    }
    if (options?.ownerUserId) {
      params.set("ownerUserId", options.ownerUserId);
    }
    if (options?.search) {
      params.set("search", options.search);
    }
    const query = params.toString();
    return this.getList<TenantCostCenterRecord>(
      `/api/tenant/cost-centers${query ? `?${query}` : ""}`,
    );
  }

  async getCostCenter(code: string): Promise<TenantCostCenterRecord> {
    return this.get<TenantCostCenterRecord>(
      `/api/tenant/cost-centers/${encodeURIComponent(code)}`,
    );
  }

  async getTenantCostCenterCoverageReport(): Promise<TenantCostCenterCoverageReport> {
    return this.get<TenantCostCenterCoverageReport>(
      "/api/tenant/cost-centers/coverage",
    );
  }

  async upsertCostCenter(
    command: UpsertTenantCostCenterCommand,
  ): Promise<TenantCostCenterRecord> {
    return this.post<TenantCostCenterRecord>("/api/tenant/cost-centers", {
      body: command,
    });
  }

  async disableCostCenter(
    command: DisableTenantCostCenterCommand,
  ): Promise<TenantCostCenterRecord> {
    return this.post<TenantCostCenterRecord>(
      "/api/tenant/cost-centers/disable",
      { body: command },
    );
  }

  async getTenantQuotaSummary(): Promise<TenantQuotaSummary> {
    return this.get<TenantQuotaSummary>("/api/tenant/quotas");
  }

  async listTenantProgramUsage(): Promise<TenantProgramUsageRecord[]> {
    return this.getList<TenantProgramUsageRecord>("/api/tenant/program-usage");
  }

  async getCostCenterQuotaSummary(
    code: string,
  ): Promise<TenantCostCenterQuotaSummary> {
    return this.get<TenantCostCenterQuotaSummary>(
      `/api/tenant/cost-centers/${encodeURIComponent(code)}/quota`,
    );
  }

  async getTenantCostCenterQuota(
    code: string,
  ): Promise<TenantCostCenterQuotaSummary> {
    return this.getCostCenterQuotaSummary(code);
  }

  async upsertTenantQuotaPolicy(
    command: UpsertTenantQuotaPolicyCommand,
  ): Promise<TenantQuotaPolicyRecord> {
    return this.post<TenantQuotaPolicyRecord>("/api/tenant/quotas/policies", {
      body: command,
    });
  }

  async previewTenantBookingQuotaImpact(options: {
    amountMinor?: number;
    estimatedAmountMinor?: number;
    costCenter?: string;
    costCenterCode?: string;
    currency?: string;
    tripStartsAt?: string;
    reservationWindowStart: string;
    bookingId?: string | null;
  }): Promise<TenantBookingQuotaImpactPreview> {
    return this.post<TenantBookingQuotaImpactPreview>(
      "/api/tenant/quotas/preview",
      {
        body: {
          bookingId: options.bookingId,
          costCenterCode: options.costCenterCode ?? options.costCenter,
          estimatedAmountMinor:
            options.estimatedAmountMinor ?? options.amountMinor ?? null,
          currency: options.currency,
          reservationWindowStart: options.reservationWindowStart,
        },
      },
    );
  }

  async listTenantQuotaLedger(
    options: {
      periodKey?: string;
      costCenterCode?: string;
      bookingId?: string;
    } = {},
  ): Promise<TenantQuotaLedgerEntry[]> {
    const params = new URLSearchParams();
    if (options.periodKey) {
      params.set("periodKey", options.periodKey);
    }
    if (options.costCenterCode) {
      params.set("costCenterCode", options.costCenterCode);
    }
    if (options.bookingId) {
      params.set("bookingId", options.bookingId);
    }

    return this.getList<TenantQuotaLedgerEntry>(
      `/api/tenant/quotas/ledger${params.size > 0 ? `?${params.toString()}` : ""}`,
    );
  }

  async listApprovalRules(
    query: ListTenantApprovalRulesQuery = {},
  ): Promise<TenantApprovalRuleRecord[]> {
    const params = new URLSearchParams();
    if (query.activeOnly) {
      params.set("activeOnly", "true");
    }
    if (query.search) {
      params.set("search", query.search);
    }
    if (query.action) {
      params.set("action", query.action);
    }
    return this.getList<TenantApprovalRuleRecord>(
      `/api/tenant/approval-rules${params.size > 0 ? `?${params.toString()}` : ""}`,
    );
  }

  async upsertApprovalRule(
    command: UpsertTenantApprovalRuleCommand,
    ruleId?: string,
  ): Promise<TenantApprovalRuleRecord> {
    if (ruleId) {
      return this.put<TenantApprovalRuleRecord>(
        `/api/tenant/approval-rules/${encodeURIComponent(ruleId)}`,
        { body: command },
      );
    }
    return this.post<TenantApprovalRuleRecord>("/api/tenant/approval-rules", {
      body: command,
    });
  }

  async reorderApprovalRules(
    command: ReorderTenantApprovalRulesCommand,
  ): Promise<TenantApprovalRuleRecord[]> {
    return this.post<TenantApprovalRuleRecord[]>(
      "/api/tenant/approval-rules/reorder",
      { body: command },
    );
  }

  async evaluateApprovalRules(
    command: EvaluateTenantApprovalRuleCommand,
  ): Promise<TenantApprovalEvaluationResult> {
    return this.post<TenantApprovalEvaluationResult>(
      "/api/tenant/approval-rules/evaluate",
      { body: command },
    );
  }

  async disableApprovalRule(ruleId: string): Promise<TenantApprovalRuleRecord> {
    return this.post<TenantApprovalRuleRecord>(
      `/api/tenant/approval-rules/${encodeURIComponent(ruleId)}/disable`,
    );
  }

  async listApprovalRequests(
    query: ListTenantBookingApprovalRequestsQuery = {},
  ): Promise<TenantBookingApprovalRequestRecord[]> {
    const params = new URLSearchParams();
    if (query.status) {
      params.set("status", query.status);
    }
    if (query.bookingId) {
      params.set("bookingId", query.bookingId);
    }
    return this.getList<TenantBookingApprovalRequestRecord>(
      `/api/tenant/approval-requests${params.size > 0 ? `?${params.toString()}` : ""}`,
    );
  }

  async getApprovalRequest(
    approvalRequestId: string,
  ): Promise<TenantBookingApprovalRequestRecord> {
    return this.get<TenantBookingApprovalRequestRecord>(
      `/api/tenant/approval-requests/${encodeURIComponent(approvalRequestId)}`,
    );
  }

  async approveApprovalRequest(
    approvalRequestId: string,
    command: ApproveTenantBookingApprovalRequestCommand = {},
  ): Promise<TenantBookingApprovalRequestRecord> {
    return this.post<TenantBookingApprovalRequestRecord>(
      `/api/tenant/approval-requests/${encodeURIComponent(approvalRequestId)}/approve`,
      { body: command },
    );
  }

  async rejectApprovalRequest(
    approvalRequestId: string,
    command: RejectTenantBookingApprovalRequestCommand,
  ): Promise<TenantBookingApprovalRequestRecord> {
    return this.post<TenantBookingApprovalRequestRecord>(
      `/api/tenant/approval-requests/${encodeURIComponent(approvalRequestId)}/reject`,
      { body: command },
    );
  }

  async escalateApprovalRequest(
    approvalRequestId: string,
    command: EscalateTenantBookingApprovalRequestCommand = {},
  ): Promise<TenantBookingApprovalRequestRecord> {
    return this.post<TenantBookingApprovalRequestRecord>(
      `/api/tenant/approval-requests/${encodeURIComponent(approvalRequestId)}/escalate`,
      { body: command },
    );
  }

  async listAddressExportView(): Promise<TenantAddressExportViewRecord[]> {
    return this.getList<TenantAddressExportViewRecord>(
      "/api/tenant/addresses/export-view",
    );
  }
  async upsertAddress(command: UpsertTenantAddressCommand) {
    return this.post("/api/tenant/addresses", { body: command });
  }

  async listApiKeys(): Promise<TenantApiKeyRecord[]> {
    return this.getList<TenantApiKeyRecord>("/api/tenant/api-keys");
  }

  async issueApiKey(
    command: IssueTenantApiKeyCommand,
  ): Promise<TenantApiKeyIssued> {
    return this.post<TenantApiKeyIssued>("/api/tenant/api-keys", {
      body: command,
    });
  }

  async rotateApiKey(
    apiKeyId: string,
    command: RotateTenantApiKeyCommand,
  ): Promise<TenantApiKeyIssued> {
    return this.post<TenantApiKeyIssued>(
      `/api/tenant/api-keys/${encodeURIComponent(apiKeyId)}/rotate`,
      { body: command },
    );
  }

  async listWebhooks(): Promise<TenantWebhookEndpoint[]> {
    return this.getList<TenantWebhookEndpoint>("/api/tenant/webhooks");
  }

  async createWebhookEndpoint(
    command: CreateTenantWebhookEndpointCommand,
    options?: RequestOptions,
  ) {
    return this.post("/api/tenant/webhooks", {
      ...options,
      body: command,
    });
  }

  async updateWebhookEndpoint(
    webhookId: string,
    command: UpdateTenantWebhookEndpointCommand,
    options?: RequestOptions,
  ): Promise<TenantWebhookEndpoint> {
    return this.post(`/api/tenant/webhooks/${encodeURIComponent(webhookId)}`, {
      ...options,
      body: command,
    });
  }

  async disableWebhookEndpoint(
    webhookId: string,
    command?: {
      reason?: string;
    },
    options?: RequestOptions,
  ): Promise<TenantWebhookEndpoint> {
    const body: UpdateTenantWebhookEndpointCommand = {
      status: "disabled",
      ...(command?.reason ? { disableReason: command.reason } : {}),
    };
    return this.post(`/api/tenant/webhooks/${encodeURIComponent(webhookId)}`, {
      ...options,
      body,
    });
  }

  async deleteWebhookEndpoint(
    webhookId: string,
    command: DeleteTenantWebhookEndpointCommand,
    options?: RequestOptions,
  ) {
    return this.delete(
      `/api/tenant/webhooks/${encodeURIComponent(webhookId)}`,
      {
        ...options,
        body: command,
      },
    );
  }

  async sendTestWebhook(
    command: SendTestWebhookCommand,
    options?: RequestOptions,
  ): Promise<{ deliveryId: string | null; httpStatus: number }> {
    return this.post<{ deliveryId: string | null; httpStatus: number }>(
      "/api/tenant/webhooks/test",
      {
        ...options,
        body: command,
      },
    );
  }

  async listWebhookDeliveries(
    webhookId: string,
  ): Promise<WebhookDeliveryRecord[]> {
    return this.getList<WebhookDeliveryRecord>(
      `/api/tenant/webhooks/${encodeURIComponent(webhookId)}/deliveries`,
    );
  }

  async retryWebhookDelivery(
    webhookId: string,
    deliveryId: string,
    options?: RequestOptions,
  ): Promise<WebhookDeliveryRecord> {
    return this.post<WebhookDeliveryRecord>(
      `/api/tenant/webhooks/${encodeURIComponent(webhookId)}/deliveries/${encodeURIComponent(deliveryId)}/retry`,
      {
        ...options,
      },
    );
  }

  async revokeApiKey(keyId: string) {
    return this.post(
      `/api/tenant/api-keys/${encodeURIComponent(keyId)}/revoke`,
    );
  }

  async listNotifications(): Promise<NotificationRecord[]> {
    return this.getList<NotificationRecord>("/api/notifications");
  }

  async listTenantNotificationFeed(): Promise<NotificationRecord[]> {
    return this.getList<NotificationRecord>("/api/tenant/notifications/feed");
  }

  async getTenantIntegrationGovernancePackage(): Promise<TenantIntegrationGovernancePackage> {
    return this.get<TenantIntegrationGovernancePackage>(
      "/api/tenant/integration-governance",
    );
  }

  async getTenantIntegrationReadiness(): Promise<TenantIntegrationReadinessSummary> {
    return this.get<TenantIntegrationReadinessSummary>(
      "/api/tenant/integration-governance/readiness",
    );
  }

  async getTenantIntegrationReadinessSummary(): Promise<TenantIntegrationReadinessSummary> {
    return this.getTenantIntegrationReadiness();
  }

  async getTenantEnabledModules(
    options?: RequestOptions,
  ): Promise<TenantEnabledModulesPayload> {
    return this.get<TenantEnabledModulesPayload>(
      "/api/tenant/modules",
      options,
    );
  }

  async getNotificationPreferences(): Promise<TenantNotificationPreferences> {
    return this.get<TenantNotificationPreferences>("/api/tenant/notifications");
  }

  async updateNotifications(command: UpdateTenantNotificationsCommand) {
    return this.post("/api/tenant/notifications", { body: command });
  }

  async getSlaProfile() {
    return this.get("/api/tenant/sla");
  }

  async getSlaProfileView(): Promise<TenantSlaProfileView> {
    return this.get<TenantSlaProfileView>("/api/tenant/sla/view");
  }

  async updateSlaProfile(command: UpdateTenantSlaProfileCommand) {
    return this.post("/api/tenant/sla", { body: command });
  }

  async recalculateSlaBookings(command: RecalculateTenantSlaBookingsCommand) {
    return this.post("/api/tenant/sla/recalculate", { body: command });
  }

  async listTenantUsers(): Promise<
    TenantUsersListEnvelope | TenantUserRoleRecord[]
  > {
    return this.get<TenantUsersListEnvelope | TenantUserRoleRecord[]>(
      "/api/tenant/users",
    );
  }

  async listTenantSessions(): Promise<TenantSessionInventoryRecord[]> {
    return this.getList<TenantSessionInventoryRecord>("/api/tenant/sessions");
  }

  async revokeTenantSession(
    sessionId: string,
    command: RevokeTenantSessionCommand = {},
  ): Promise<TenantSessionInventoryRecord> {
    return this.post<TenantSessionInventoryRecord>(
      `/api/tenant/sessions/${encodeURIComponent(sessionId)}/revoke`,
      { body: command },
    );
  }

  async listTenantRoles(): Promise<TenantRoleCatalogRecord[]> {
    return this.getList<TenantRoleCatalogRecord>("/api/tenant/roles");
  }

  async createTenantUser(command: CreateTenantUserCommand) {
    return this.post("/api/tenant/users", { body: command });
  }

  async updateTenantRole(userId: string, command: UpdateTenantRoleCommand) {
    return this.post(`/api/tenant/users/${userId}/role`, { body: command });
  }

  async listAuditLogs(options?: {
    auditId?: string;
  }): Promise<AuditLogRecord[]> {
    const suffix = options?.auditId
      ? `?auditId=${encodeURIComponent(options.auditId)}`
      : "";
    return this.getList<AuditLogRecord>(`/api/audit${suffix}`);
  }

  async listTenantAuditLogs(options: { tenantId?: string } = {}) {
    return this.getList<AuditLogRecord>("/api/tenant/audit", {
      ...(options.tenantId
        ? {
            headers: {
              "x-tenant-id": options.tenantId,
            },
          }
        : {}),
    });
  }

  async listEvidencePolicies(): Promise<EvidenceRetentionPolicyRecord[]> {
    const result = await this.get<EvidenceGovernanceCatalog>(
      "/api/audit/evidence-policies",
    );
    return result.policies;
  }

  async getEvidencePolicy(
    family: EvidenceRetentionFamily,
  ): Promise<EvidenceRetentionPolicyRecord> {
    return this.get<EvidenceRetentionPolicyRecord>(
      `/api/audit/evidence-policies/${encodeURIComponent(family)}`,
    );
  }

  async getEvidenceSubjectGovernance(
    family: EvidenceRetentionFamily,
    subjectId: string,
    options?: {
      tenantId?: string | null;
      manifestHash?: string | null;
    },
  ): Promise<EvidenceSubjectGovernanceRecord> {
    const params = new URLSearchParams();
    if (options?.tenantId) {
      params.set("tenantId", options.tenantId);
    }
    if (options?.manifestHash) {
      params.set("manifestHash", options.manifestHash);
    }
    const query = params.toString();
    return this.get<EvidenceSubjectGovernanceRecord>(
      `/api/audit/evidence-governance/${encodeURIComponent(family)}/${encodeURIComponent(subjectId)}${query ? `?${query}` : ""}`,
    );
  }

  async listEvidenceLegalHolds(): Promise<EvidenceLegalHoldRecord[]> {
    return this.getList<EvidenceLegalHoldRecord>("/api/audit/legal-holds");
  }

  async placeEvidenceLegalHold(
    command: CreateEvidenceLegalHoldCommand,
  ): Promise<EvidenceLegalHoldRecord> {
    return this.post<EvidenceLegalHoldRecord>("/api/audit/legal-holds", {
      body: command,
    });
  }

  async releaseEvidenceLegalHold(
    holdId: string,
    command: ReleaseEvidenceLegalHoldCommand,
  ): Promise<EvidenceLegalHoldRecord> {
    return this.post<EvidenceLegalHoldRecord>(
      `/api/audit/legal-holds/${encodeURIComponent(holdId)}/release`,
      {
        body: command,
      },
    );
  }

  async listEvidenceDeletionExceptions(): Promise<
    EvidenceDeletionExceptionRecord[]
  > {
    return this.getList<EvidenceDeletionExceptionRecord>(
      "/api/audit/deletion-exceptions",
    );
  }

  async registerEvidenceDeletionException(
    command: CreateEvidenceDeletionExceptionCommand,
  ): Promise<EvidenceDeletionExceptionRecord> {
    return this.post<EvidenceDeletionExceptionRecord>(
      "/api/audit/deletion-exceptions",
      {
        body: command,
      },
    );
  }

  async resolveEvidenceDeletionException(
    exceptionId: string,
    command: ResolveEvidenceDeletionExceptionCommand,
  ): Promise<EvidenceDeletionExceptionRecord> {
    return this.post<EvidenceDeletionExceptionRecord>(
      `/api/audit/deletion-exceptions/${encodeURIComponent(exceptionId)}/resolve`,
      {
        body: command,
      },
    );
  }

  async listSandboxInvestigations(): Promise<{
    items: AccidentCaseRecord[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: AccidentCaseRecord[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>("/api/platform-admin/investigations");
  }

  async getSandboxInvestigation(caseId: string): Promise<{
    item: AccidentCaseRecord;
    refresh: UiRefreshMetadata;
  }> {
    return this.get<{
      item: AccidentCaseRecord;
      refresh: UiRefreshMetadata;
    }>(`/api/platform-admin/investigations/${encodeURIComponent(caseId)}`);
  }

  async getSandboxInvestigationTimeline(caseId: string): Promise<{
    items: AccidentTimelineEntry[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: AccidentTimelineEntry[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>(
      `/api/platform-admin/investigations/${encodeURIComponent(caseId)}/timeline`,
    );
  }

  async listSandboxTakeoverReviews(): Promise<{
    items: CorrelatedTakeoverCase[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: CorrelatedTakeoverCase[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>("/api/platform-admin/compliance/takeover-reviews");
  }

  async listSandboxEvidenceDiscrepancies(): Promise<{
    items: EvidenceDiscrepancyCase[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: EvidenceDiscrepancyCase[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>("/api/platform-admin/compliance/evidence-discrepancies");
  }

  async getSandboxEvidenceManifest(manifestId: string): Promise<{
    item: SandboxEvidenceManifestView;
    refresh: UiRefreshMetadata;
  }> {
    return this.get<{
      item: SandboxEvidenceManifestView;
      refresh: UiRefreshMetadata;
    }>(
      `/api/platform-admin/evidence/manifests/${encodeURIComponent(manifestId)}`,
    );
  }

  async listSandboxControlledExports(): Promise<{
    items: SandboxControlledEvidenceExportRecord[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: SandboxControlledEvidenceExportRecord[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>("/api/platform-admin/evidence/exports");
  }

  async requestSandboxControlledExport(
    command: RequestSandboxControlledEvidenceExportCommand,
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>(
      "/api/platform-admin/evidence/exports/request",
      {
        body: command,
      },
    );
  }

  async approveSandboxControlledExport(
    exportRequestId: string,
    command: ApproveSandboxControlledEvidenceExportCommand = {},
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>(
      `/api/platform-admin/evidence/exports/${encodeURIComponent(exportRequestId)}/approve`,
      {
        body: command,
      },
    );
  }

  async listSandboxLegalHolds(): Promise<{
    items: SandboxLegalHoldRecord[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: SandboxLegalHoldRecord[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>("/api/platform-admin/evidence/legal-holds");
  }

  async placeSandboxLegalHold(
    command: CreateSandboxLegalHoldCommand,
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>(
      "/api/platform-admin/evidence/legal-holds",
      {
        body: command,
      },
    );
  }

  async requestSandboxLegalHoldRelease(
    holdId: string,
    command: RequestSandboxLegalHoldReleaseCommand,
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>(
      `/api/platform-admin/evidence/legal-holds/${encodeURIComponent(holdId)}/release-request`,
      {
        body: command,
      },
    );
  }

  async approveSandboxLegalHoldRelease(
    holdId: string,
    command: ApproveSandboxLegalHoldReleaseCommand = {},
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>(
      `/api/platform-admin/evidence/legal-holds/${encodeURIComponent(holdId)}/release-approve`,
      {
        body: command,
      },
    );
  }

  async listSandboxRegulatoryReports(): Promise<{
    items: RegulatoryReportFiling[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: RegulatoryReportFiling[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>("/api/platform-admin/regulatory-reports");
  }

  async submitSandboxRegulatoryReport(
    reportId: string,
    command: SubmitRegulatoryReportCommand = {},
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>(
      `/api/platform-admin/regulatory-reports/${encodeURIComponent(reportId)}/submit`,
      {
        body: command,
      },
    );
  }

  async listSandboxRegulatorCases(): Promise<{
    items: SandboxRegulatorCaseSummary[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: SandboxRegulatorCaseSummary[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>("/api/platform-admin/compliance/regulator-cases");
  }

  async getSandboxRegulatorCase(caseId: string): Promise<{
    item: SandboxRegulatorCaseView;
    refresh: UiRefreshMetadata;
  }> {
    return this.get<{
      item: SandboxRegulatorCaseView;
      refresh: UiRefreshMetadata;
    }>(
      `/api/platform-admin/compliance/regulator-cases/${encodeURIComponent(caseId)}`,
    );
  }

  async listSandboxRegulatorCaseExports(caseId: string): Promise<{
    items: SandboxControlledEvidenceExportRecord[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: SandboxControlledEvidenceExportRecord[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>(
      `/api/platform-admin/compliance/regulator-cases/${encodeURIComponent(caseId)}/exports`,
    );
  }

  async requestSandboxRegulatorCaseExport(
    caseId: string,
    command: RequestSandboxRegulatorCaseExportCommand,
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>(
      `/api/platform-admin/compliance/regulator-cases/${encodeURIComponent(caseId)}/exports`,
      {
        body: command,
      },
    );
  }

  async listSandboxRegulatorCaseAccessLogs(caseId: string): Promise<{
    items: SandboxRegulatorCaseAccessLogRecord[];
    refresh: UiRefreshMetadata;
    emptyState?: EmptyStateEnvelope;
  }> {
    return this.get<{
      items: SandboxRegulatorCaseAccessLogRecord[];
      refresh: UiRefreshMetadata;
      emptyState?: EmptyStateEnvelope;
    }>(
      `/api/platform-admin/compliance/regulator-cases/${encodeURIComponent(caseId)}/access-logs`,
    );
  }

  async getOperationalObservability(): Promise<OperationalObservabilitySnapshot> {
    return this.get<OperationalObservabilitySnapshot>(
      "/api/operational-observability",
    );
  }

  // ── Forwarder ──

  async listForwarderOrders(): Promise<ForwardedOrderRecord[]> {
    return this.getList<ForwardedOrderRecord>("/api/forwarder/orders");
  }

  async getForwarderAdaptersHealth() {
    return this.getList("/api/forwarder/adapters/health");
  }

  async listForwarderSyncErrors(): Promise<ForwardedOrderRecord[]> {
    return this.getList<ForwardedOrderRecord>(
      "/api/forwarder/orders/sync-errors",
    );
  }

  async listForwarderReconciliationIssues(): Promise<
    ForwarderReconciliationIssue[]
  > {
    return this.getList<ForwarderReconciliationIssue>(
      "/api/forwarder/reconciliation-issues",
    );
  }

  // ── Platform Admin ──

  async listPublicInfo(): Promise<PublicInfoVersionRecord[]> {
    return this.getList<PublicInfoVersionRecord>(
      "/api/platform-admin/public-info",
    );
  }

  async createPublicInfoVersion(
    command: CreatePublicInfoVersionCommand,
  ): Promise<PublicInfoVersionRecord> {
    return this.post<PublicInfoVersionRecord>(
      "/api/platform-admin/public-info",
      {
        body: command,
      },
    );
  }

  async publishPublicInfoVersion(
    versionId: string,
    command: PublishPublicInfoVersionCommand,
  ): Promise<PublicInfoVersionRecord> {
    return this.post<PublicInfoVersionRecord>(
      `/api/platform-admin/public-info/${versionId}/publish`,
      { body: command },
    );
  }

  async deletePublicInfoVersion(
    versionId: string,
  ): Promise<PublicInfoVersionRecord> {
    return this.delete<PublicInfoVersionRecord>(
      `/api/platform-admin/public-info/${versionId}`,
    );
  }

  async listPlacards(): Promise<PlacardVersionRecord[]> {
    return this.getList<PlacardVersionRecord>("/api/platform-admin/placards");
  }

  async generatePlacardVersion(
    command: GeneratePlacardVersionCommand,
  ): Promise<PlacardVersionRecord> {
    return this.post<PlacardVersionRecord>("/api/platform-admin/placards", {
      body: command,
    });
  }

  async publishPlacardVersion(
    placardVersionId: string,
    command: PublishPlacardVersionCommand = {},
  ): Promise<PlacardVersionRecord> {
    return this.post<PlacardVersionRecord>(
      `/api/platform-admin/placards/${placardVersionId}/publish`,
      { body: command },
    );
  }

  async listPlatformTenants(): Promise<PlatformAdminTenantRecord[]> {
    return this.getList<PlatformAdminTenantRecord>(
      "/api/platform-admin/tenants",
    );
  }

  async getPlatformTenantGovernanceSummary(
    query: PlatformTenantGovernanceSummaryQuery = {},
  ): Promise<PlatformTenantGovernanceSummaryResponse> {
    const params = new URLSearchParams();

    if (typeof query.page === "number") {
      params.set("page", String(query.page));
    }
    if (typeof query.pageSize === "number") {
      params.set("pageSize", String(query.pageSize));
    }

    const search = params.size > 0 ? `?${params.toString()}` : "";
    return this.get<PlatformTenantGovernanceSummaryResponse>(
      `/api/admin/tenant-governance/summary${search}`,
    );
  }

  // ── Sandbox governance (P2-GOV-001/002 · admin/sandbox-governance) ──────────

  async listSandboxExperiments(
    asOf?: string,
  ): Promise<SandboxExperimentProgramRecord[]> {
    const search = asOf ? `?asOf=${encodeURIComponent(asOf)}` : "";
    return this.getList<SandboxExperimentProgramRecord>(
      `/api/admin/sandbox-governance/experiments${search}`,
    );
  }

  async getSandboxExperiment(
    experimentId: string,
    asOf?: string,
  ): Promise<SandboxExperimentProgramRecord> {
    const search = asOf ? `?asOf=${encodeURIComponent(asOf)}` : "";
    return this.get<SandboxExperimentProgramRecord>(
      `/api/admin/sandbox-governance/experiments/${encodeURIComponent(
        experimentId,
      )}${search}`,
    );
  }

  async listSandboxJurisdictions(
    asOf?: string,
  ): Promise<SandboxJurisdictionProfileRecord[]> {
    const search = asOf ? `?asOf=${encodeURIComponent(asOf)}` : "";
    return this.getList<SandboxJurisdictionProfileRecord>(
      `/api/admin/sandbox-governance/jurisdictions${search}`,
    );
  }

  async listSandboxOperatingAreas(): Promise<ApprovedOperatingAreaRecord[]> {
    return this.getList<ApprovedOperatingAreaRecord>(
      "/api/admin/sandbox-governance/operating-areas",
    );
  }

  async listSandboxRoutes(): Promise<ApprovedRouteRecord[]> {
    return this.getList<ApprovedRouteRecord>(
      "/api/admin/sandbox-governance/routes",
    );
  }

  async listSandboxVehicleEnrollments(): Promise<VehicleEnrollmentRecord[]> {
    return this.getList<VehicleEnrollmentRecord>(
      "/api/admin/sandbox-governance/vehicle-enrollments",
    );
  }

  async listSandboxSafetyOperatorQualifications(): Promise<
    SafetyOperatorQualificationRecord[]
  > {
    return this.getList<SafetyOperatorQualificationRecord>(
      "/api/admin/sandbox-governance/safety-operator-qualifications",
    );
  }

  async suspendSandboxExperiment(
    experimentId: string,
    command: SuspendSandboxExperimentAuthorizationsCommand = {},
  ): Promise<SandboxExperimentProgramRecord> {
    return this.post<SandboxExperimentProgramRecord>(
      `/api/admin/sandbox-governance/experiments/${encodeURIComponent(
        experimentId,
      )}/suspend`,
      { body: command },
    );
  }

  async resumeSandboxExperimentAuthorizations(
    experimentId: string,
    command: ResumeSandboxExperimentAuthorizationsCommand = {},
  ): Promise<SandboxExperimentProgramRecord> {
    return this.post<SandboxExperimentProgramRecord>(
      `/api/admin/sandbox-governance/experiments/${encodeURIComponent(
        experimentId,
      )}/resume-authorizations`,
      { body: command },
    );
  }

  async getRegulatoryComplianceSummary(
    experimentId: string,
    asOf?: string,
  ): Promise<RegulatoryComplianceSummaryRecord> {
    const query = asOf ? `?asOf=${encodeURIComponent(asOf)}` : "";
    return this.get<RegulatoryComplianceSummaryRecord>(
      `/api/regulatory/experiments/${encodeURIComponent(
        experimentId,
      )}/compliance-summary${query}`,
    );
  }

  async generateResumeAuthorizationDossier(
    experimentId: string,
    command: GenerateResumeAuthorizationDossierCommand = {},
  ): Promise<ResumeAuthorizationDossierRecord> {
    return this.post<ResumeAuthorizationDossierRecord>(
      `/api/regulatory/experiments/${encodeURIComponent(
        experimentId,
      )}/resume-dossiers`,
      { body: command },
    );
  }

  async getResumeAuthorizationDossier(
    dossierId: string,
  ): Promise<ResumeAuthorizationDossierRecord> {
    return this.get<ResumeAuthorizationDossierRecord>(
      `/api/regulatory/resume-dossiers/${encodeURIComponent(dossierId)}`,
    );
  }

  async listPlatformPartnerEntries(): Promise<PartnerChannelEntryRecord[]> {
    return this.getList<PartnerChannelEntryRecord>(
      "/api/platform-admin/partner-entries",
    );
  }

  async listReferralRevenueShareRules(
    entrySlug?: string,
  ): Promise<ReferralRevenueShareRule[]> {
    const search = entrySlug
      ? `?entrySlug=${encodeURIComponent(entrySlug)}`
      : "";
    return this.getList<ReferralRevenueShareRule>(
      `/api/platform-admin/referral-rates${search}`,
    );
  }

  async upsertReferralRevenueShareRule(command: {
    partnerEntrySlug: string;
    rateType: "percent" | "per_trip";
    value: number;
    currency?: string;
    effectiveFrom?: string;
    effectiveUntil?: string | null;
  }): Promise<ReferralRevenueShareRule> {
    return this.post<ReferralRevenueShareRule>(
      "/api/platform-admin/referral-rates",
      { body: command },
    );
  }

  async createPlatformPartnerEntry(
    command: CreatePartnerChannelEntryCommand,
  ): Promise<PartnerChannelEntryRecord> {
    return this.post<PartnerChannelEntryRecord>(
      "/api/platform-admin/partner-entries",
      {
        body: command,
      },
    );
  }

  async updatePlatformPartnerEntry(
    entrySlug: string,
    command: UpdatePartnerChannelEntryCommand,
  ): Promise<PartnerChannelEntryRecord> {
    return this.post<PartnerChannelEntryRecord>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}`,
      {
        body: command,
      },
    );
  }

  async activatePlatformPartnerEntry(
    entrySlug: string,
  ): Promise<PartnerChannelEntryRecord> {
    return this.post<PartnerChannelEntryRecord>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/activate`,
      {},
    );
  }

  async deactivatePlatformPartnerEntry(
    entrySlug: string,
  ): Promise<PartnerChannelEntryRecord> {
    return this.post<PartnerChannelEntryRecord>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/deactivate`,
      {},
    );
  }

  async revokePlatformPartnerEntry(
    entrySlug: string,
  ): Promise<PartnerChannelEntryRecord> {
    return this.post<PartnerChannelEntryRecord>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/revoke`,
      {},
    );
  }

  async listPlatformPartnerIngressCredentials(
    entrySlug: string,
  ): Promise<PartnerIngressCredentialRecord[]> {
    return this.getList<PartnerIngressCredentialRecord>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/credentials`,
    );
  }

  async issuePlatformPartnerIngressCredential(
    entrySlug: string,
    command: IssuePartnerIngressCredentialCommand = {},
  ): Promise<PartnerIngressCredentialIssued> {
    return this.post<PartnerIngressCredentialIssued>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/credentials/issue`,
      {
        body: command,
      },
    );
  }

  async revokePlatformPartnerIngressCredential(
    entrySlug: string,
    keyId: string,
    command: RevokePartnerIngressCredentialCommand = {},
  ): Promise<PartnerIngressCredentialRecord> {
    return this.post<PartnerIngressCredentialRecord>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/credentials/${encodeURIComponent(keyId)}/revoke`,
      {
        body: command,
      },
    );
  }

  async createPlatformTenant(
    command: CreatePlatformTenantCommand,
  ): Promise<PlatformAdminTenantRecord> {
    return this.post<PlatformAdminTenantRecord>("/api/platform-admin/tenants", {
      body: command,
    });
  }

  async updatePlatformTenantSettings(
    tenantId: string,
    command: UpdatePlatformTenantSettingsCommand,
  ): Promise<PlatformAdminTenantRecord> {
    return this.post<PlatformAdminTenantRecord>(
      `/api/platform-admin/tenants/${tenantId}/settings`,
      { body: command },
    );
  }

  async getPlatformTenant(
    tenantId: string,
  ): Promise<PlatformAdminTenantRecord> {
    return this.get<PlatformAdminTenantRecord>(
      `/api/platform-admin/tenants/${encodeURIComponent(tenantId)}`,
    );
  }

  async updatePlatformTenantOnboarding(
    tenantId: string,
    command: UpdatePlatformTenantOnboardingCommand,
  ): Promise<PlatformAdminTenantRecord> {
    return this.post<PlatformAdminTenantRecord>(
      `/api/platform-admin/tenants/${encodeURIComponent(tenantId)}/onboarding`,
      { body: command },
    );
  }

  async setPlatformTenantRolloutStage(
    tenantId: string,
    command: SetPlatformTenantRolloutStageCommand,
  ): Promise<PlatformAdminTenantRecord> {
    return this.post<PlatformAdminTenantRecord>(
      `/api/platform-admin/tenants/${encodeURIComponent(tenantId)}/rollout`,
      { body: command },
    );
  }

  async listPlatformAdminUsers(): Promise<PlatformAdminUserRecord[]> {
    return this.getList<PlatformAdminUserRecord>("/api/platform-admin/users");
  }

  async createPlatformAdminUser(
    command: CreatePlatformAdminUserCommand,
  ): Promise<PlatformAdminUserRecord> {
    return this.post<PlatformAdminUserRecord>("/api/platform-admin/users", {
      body: command,
    });
  }

  async updatePlatformAdminUserRole(
    userId: string,
    command: UpdatePlatformAdminUserRoleCommand,
  ): Promise<PlatformAdminUserRecord> {
    return this.post<PlatformAdminUserRecord>(
      `/api/platform-admin/users/${userId}/role`,
      { body: command },
    );
  }

  async listPlatformNotices(): Promise<PlatformNoticeRecord[]> {
    return this.getList<PlatformNoticeRecord>("/api/platform-admin/notices");
  }

  async createPlatformNotice(
    command: CreatePlatformNoticeCommand,
  ): Promise<PlatformNoticeRecord> {
    return this.post<PlatformNoticeRecord>("/api/platform-admin/notices", {
      body: command,
    });
  }

  async resolvePlatformNotice(noticeId: string): Promise<PlatformNoticeRecord> {
    return this.post<PlatformNoticeRecord>(
      `/api/platform-admin/notices/${noticeId}/resolve`,
    );
  }

  async getMaintenanceMode(): Promise<PlatformMaintenanceModeRecord> {
    return this.get<PlatformMaintenanceModeRecord>(
      "/api/platform-admin/maintenance-mode",
    );
  }

  async setMaintenanceMode(
    command: SetPlatformMaintenanceModeCommand,
  ): Promise<PlatformMaintenanceModeRecord> {
    return this.post<PlatformMaintenanceModeRecord>(
      "/api/platform-admin/maintenance-mode",
      { body: command },
    );
  }

  async listPlatformFareVersions(): Promise<MultiTaxiFareManagementList> {
    const result = await this.fetchEnvelope<MultiTaxiFareManagementWireList>(
      "GET",
      "/api/platform-admin/multi-taxi/fare-versions",
    );
    const wire = deepToCamelCase(
      result.data,
    ) as MultiTaxiFareManagementWireList;
    return { ...wire, items: wire.items.map(decodeManagedFareVersion) };
  }

  async getPlatformFareVersion(
    id: string,
  ): Promise<MultiTaxiManagedFareVersion> {
    const result = await this.fetchEnvelope<MultiTaxiManagedFareWireVersion>(
      "GET",
      `/api/platform-admin/multi-taxi/fare-versions/${encodeURIComponent(id)}`,
    );
    return decodeManagedFareVersion(result.data);
  }

  async createPlatformFareVersion(
    command: CreatePlatformFareVersionCommand,
    idempotencyKey: string,
  ): Promise<MultiTaxiManagedFareVersion> {
    const result = await this.fetchEnvelope<MultiTaxiManagedFareWireVersion>(
      "POST",
      "/api/platform-admin/multi-taxi/fare-versions",
      { body: command, idempotencyKey },
    );
    return decodeManagedFareVersion(result.data);
  }

  async updatePlatformFareVersion(
    id: string,
    command: UpdatePlatformFareVersionCommand,
    idempotencyKey: string,
  ): Promise<MultiTaxiManagedFareVersion> {
    const result = await this.fetchEnvelope<MultiTaxiManagedFareWireVersion>(
      "PUT",
      `/api/platform-admin/multi-taxi/fare-versions/${encodeURIComponent(id)}`,
      { body: command, idempotencyKey },
    );
    return decodeManagedFareVersion(result.data);
  }

  async recordPlatformFareVersionFiling(
    id: string,
    command: RecordPlatformFareVersionFilingCommand,
    idempotencyKey: string,
  ): Promise<MultiTaxiManagedFareVersion> {
    const result = await this.fetchEnvelope<MultiTaxiManagedFareWireVersion>(
      "POST",
      `/api/platform-admin/multi-taxi/fare-versions/${encodeURIComponent(id)}/file`,
      { body: command, idempotencyKey },
    );
    return decodeManagedFareVersion(result.data);
  }

  async schedulePlatformFareVersion(
    id: string,
    command: SchedulePlatformFareVersionCommand,
    idempotencyKey: string,
  ): Promise<MultiTaxiManagedFareVersion> {
    const result = await this.fetchEnvelope<MultiTaxiManagedFareWireVersion>(
      "POST",
      `/api/platform-admin/multi-taxi/fare-versions/${encodeURIComponent(id)}/schedule`,
      { body: command, idempotencyKey },
    );
    return decodeManagedFareVersion(result.data);
  }

  async retirePlatformFareVersion(
    id: string,
    command: RetirePlatformFareVersionCommand,
    idempotencyKey: string,
  ): Promise<MultiTaxiManagedFareVersion> {
    const result = await this.fetchEnvelope<MultiTaxiManagedFareWireVersion>(
      "POST",
      `/api/platform-admin/multi-taxi/fare-versions/${encodeURIComponent(id)}/retire`,
      { body: command, idempotencyKey },
    );
    return decodeManagedFareVersion(result.data);
  }

  async listSubsidyRules() {
    return this.getList<SubsidyRuleRecord>("/api/platform-admin/subsidy-rules");
  }

  async listSubsidyRuleVersions() {
    return this.getList<PublishedSubsidyRule>(
      "/api/platform-admin/subsidy-rules/versions",
    );
  }

  async createSubsidyDraft(
    command: CreateSubsidyDraftCommand,
    idempotencyKey: string,
  ) {
    return this.post<SubsidyDraft>("/api/platform-admin/subsidy-rules", {
      body: command,
      idempotencyKey,
    });
  }

  async updateSubsidyDraft(
    version: number,
    command: UpdateSubsidyDraftCommand,
    idempotencyKey: string,
  ) {
    return this.patch<SubsidyDraft>(
      `/api/platform-admin/subsidy-rules/${version}`,
      { body: command, idempotencyKey },
    );
  }

  async deleteSubsidyDraft(version: number, revision: number) {
    return this.delete<SubsidyDraft>(
      `/api/platform-admin/subsidy-rules/${version}?revision=${revision}`,
    );
  }

  async publishSubsidyRule(
    version: number,
    command: PublishSubsidyRuleCommand,
    idempotencyKey: string,
  ) {
    return this.post<PublishedSubsidyRule>(
      `/api/platform-admin/subsidy-rules/${version}/publish`,
      { body: command, idempotencyKey },
    );
  }

  async listPlatformPricingRules(): Promise<PlatformPricingRuleRecord[]> {
    return this.getList<PlatformPricingRuleRecord>(
      "/api/platform-admin/pricing-rules",
    );
  }

  async getProductRuleCatalog(): Promise<ProductRuleCatalog> {
    return this.get<ProductRuleCatalog>("/api/product-rule/catalog");
  }

  async createPlatformPricingRule(
    command: CreatePlatformPricingRuleCommand,
  ): Promise<PlatformPricingRuleRecord> {
    return this.post<PlatformPricingRuleRecord>(
      "/api/platform-admin/pricing-rules",
      { body: command },
    );
  }

  async publishPlatformPricingRule(
    ruleId: string,
    command: PublishPlatformPricingRuleCommand,
  ): Promise<PlatformPricingRuleRecord> {
    return this.post<PlatformPricingRuleRecord>(
      `/api/platform-admin/pricing-rules/${ruleId}/publish`,
      { body: command },
    );
  }

  async listPlatformInvoices(): Promise<TenantInvoiceRecord[]> {
    return this.getList<TenantInvoiceRecord>("/api/settlement/invoices");
  }

  async listFleetPartners(): Promise<FleetPartnerRecord[]> {
    return this.getList<FleetPartnerRecord>("/api/admin/fleet-partners");
  }

  async createFleetPartner(
    command: CreateFleetPartnerCommand,
  ): Promise<FleetPartnerRecord> {
    return this.post<FleetPartnerRecord>("/api/admin/fleet-partners", {
      body: command,
    });
  }

  async getFleetPartner(fleetPartnerId: string): Promise<FleetPartnerRecord> {
    return this.get<FleetPartnerRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}`,
    );
  }

  async updateFleetPartner(
    fleetPartnerId: string,
    command: UpdateFleetPartnerCommand,
  ): Promise<FleetPartnerRecord> {
    return this.put<FleetPartnerRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}`,
      { body: command },
    );
  }

  async listFleetHumanRoles(
    fleetPartnerId: string,
    entrySlug: string,
  ): Promise<FleetHumanRoleRecord[]> {
    return this.getList<FleetHumanRoleRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/human-roles?entrySlug=${encodeURIComponent(entrySlug)}`,
    );
  }

  async manageFleetHumanRole(
    fleetPartnerId: string,
    command: ManageFleetHumanRoleCommand,
  ): Promise<FleetHumanRoleRecord> {
    return this.put<FleetHumanRoleRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/human-roles`,
      { body: command },
    );
  }

  /** FLEET-ONB-008: Fleet staff invitation issue/list/revoke, SA/SD §2/§8. */
  async listFleetStaffInvitations(
    fleetPartnerId: string,
    entrySlug: string,
  ): Promise<FleetStaffInvitationView[]> {
    return this.getList<FleetStaffInvitationView>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/invitations?entrySlug=${encodeURIComponent(entrySlug)}`,
    );
  }

  async inviteFleetStaff(
    fleetPartnerId: string,
    command: InviteFleetStaffCommand,
  ): Promise<FleetStaffInvitationIssued> {
    return this.post<FleetStaffInvitationIssued>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/invitations`,
      { body: command },
    );
  }

  async revokeFleetStaffInvitation(
    fleetPartnerId: string,
    entrySlug: string,
    invitationId: string,
  ): Promise<FleetStaffInvitationView> {
    return this.post<FleetStaffInvitationView>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/invitations/${encodeURIComponent(invitationId)}/revoke?entrySlug=${encodeURIComponent(entrySlug)}`,
    );
  }

  /** FLEET-ONB-008: disables an active Fleet staff membership, SA/SD §8. */
  async deactivateFleetStaffMember(
    fleetPartnerId: string,
    entrySlug: string,
    membershipId: string,
  ): Promise<FleetStaffMemberView> {
    return this.post<FleetStaffMemberView>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/members/${encodeURIComponent(membershipId)}/deactivate?entrySlug=${encodeURIComponent(entrySlug)}`,
    );
  }

  async listFleetPartnerDrivers(
    fleetPartnerId: string,
  ): Promise<DriverFleetAffiliationRecord[]> {
    return this.getList<DriverFleetAffiliationRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/drivers`,
    );
  }

  async createDriverFleetAffiliation(
    driverId: string,
    command: CreateDriverFleetAffiliationCommand,
  ): Promise<DriverFleetAffiliationRecord> {
    return this.post<DriverFleetAffiliationRecord>(
      `/api/admin/drivers/${encodeURIComponent(driverId)}/fleet-affiliations`,
      { body: command },
    );
  }

  async listFleetPartnerRevenueShareRules(
    fleetPartnerId: string,
  ): Promise<FleetPartnerRevenueShareRuleRecord[]> {
    return this.getList<FleetPartnerRevenueShareRuleRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/revenue-share-rules`,
    );
  }

  async createFleetPartnerRevenueShareRule(
    fleetPartnerId: string,
    command: CreateFleetPartnerRevenueShareRuleCommand,
  ): Promise<FleetPartnerRevenueShareRuleRecord> {
    return this.post<FleetPartnerRevenueShareRuleRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/revenue-share-rules`,
      { body: command },
    );
  }

  async getFleetPartnerRevenueShareRule(
    fleetPartnerId: string,
    ruleId: string,
  ): Promise<FleetPartnerRevenueShareRuleRecord> {
    return this.get<FleetPartnerRevenueShareRuleRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/revenue-share-rules/${encodeURIComponent(ruleId)}`,
    );
  }

  async updateFleetPartnerRevenueShareRule(
    fleetPartnerId: string,
    ruleId: string,
    command: UpdateFleetPartnerRevenueShareRuleCommand,
  ): Promise<FleetPartnerRevenueShareRuleRecord> {
    return this.put<FleetPartnerRevenueShareRuleRecord>(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/revenue-share-rules/${encodeURIComponent(ruleId)}`,
      { body: command },
    );
  }

  async deleteFleetPartnerRevenueShareRule(
    fleetPartnerId: string,
    ruleId: string,
  ): Promise<void> {
    await this.delete(
      `/api/admin/fleet-partners/${encodeURIComponent(fleetPartnerId)}/revenue-share-rules/${encodeURIComponent(ruleId)}`,
    );
  }

  async listSettlementMatrix(): Promise<SettlementMatrixRecord[]> {
    return this.getList<SettlementMatrixRecord>("/api/settlement/matrix");
  }

  async suspendTenant(tenantId: string): Promise<unknown> {
    return this.post(`/api/platform-admin/tenants/${tenantId}/suspend`);
  }

  async activateTenant(tenantId: string): Promise<unknown> {
    return this.post(`/api/platform-admin/tenants/${tenantId}/activate`);
  }

  async inviteTenantRole(
    tenantId: string,
    command: InviteTenantRoleCommand,
  ): Promise<PlatformAdminTenantRecord> {
    return this.post<PlatformAdminTenantRecord>(
      `/api/platform-admin/tenants/${encodeURIComponent(tenantId)}/roles/invite`,
      { body: command },
    );
  }

  async acknowledgeTenantRole(
    tenantId: string,
    command: AcknowledgeTenantRoleCommand,
  ): Promise<PlatformAdminTenantRecord> {
    return this.post<PlatformAdminTenantRecord>(
      `/api/platform-admin/tenants/${encodeURIComponent(tenantId)}/roles/acknowledge`,
      { body: command },
    );
  }

  async rollbackHoldTenant(
    tenantId: string,
  ): Promise<PlatformAdminTenantRecord> {
    return this.post<PlatformAdminTenantRecord>(
      `/api/platform-admin/tenants/${encodeURIComponent(tenantId)}/rollback-hold`,
    );
  }

  // ── Platform Adapters ──

  async listPlatformAdapters(): Promise<PlatformAdapter[]> {
    return this.getList<PlatformAdapter>("/api/platform-admin/adapters");
  }

  async getPlatformAdapter(id: string): Promise<PlatformAdapter> {
    return this.get<PlatformAdapter>(`/api/platform-admin/adapters/${id}`);
  }

  async updatePlatformAdapter(
    id: string,
    command: UpdatePlatformAdapterCommand,
  ): Promise<PlatformAdapter> {
    return this.patch<PlatformAdapter>(`/api/platform-admin/adapters/${id}`, {
      body: command,
    });
  }

  /**
   * Throws on request failure rather than resolving — an API failure is not
   * a successful "ok"/"unknown" expiry warning and callers must not treat it
   * as one.
   */
  async getPlatformAdapterCredentialExpiryWarning(
    id: string,
  ): Promise<AdapterCredentialExpiryWarning> {
    return this.get<AdapterCredentialExpiryWarning>(
      `/api/platform-admin/adapters/${id}/credential-expiry-warning`,
    );
  }

  // ── Regulatory Registry ──

  async listVehicles(): Promise<VehicleRegistryRecord[]> {
    return this.getList<VehicleRegistryRecord>(
      "/api/regulatory-registry/vehicles",
    );
  }

  async listDrivers(filters?: {
    driverIds: string[];
  }): Promise<DriverRegistryRecord[]> {
    const driverIds = filters
      ? [...new Set(filters.driverIds.map((id) => id.trim()).filter(Boolean))]
      : undefined;
    if (driverIds?.length === 0) return [];
    const query = driverIds
      ? `?${new URLSearchParams({ driverIds: driverIds.join(",") })}`
      : "";
    return this.getList<DriverRegistryRecord>(
      `/api/regulatory-registry/drivers${query}`,
    );
  }

  async listDriverLocations(): Promise<DriverLocationSnapshot[]> {
    return this.getList<DriverLocationSnapshot>(
      "/api/regulatory-registry/driver-locations",
    );
  }

  async createDriverMaster(
    command: CreateDriverMasterCommand,
  ): Promise<DriverRegistryRecord> {
    return this.post<DriverRegistryRecord>("/api/regulatory-registry/drivers", {
      body: command,
    });
  }

  async updateDriverMasterLifecycle(
    driverId: string,
    command: UpdateDriverMasterLifecycleCommand,
  ): Promise<DriverRegistryRecord> {
    return this.post<DriverRegistryRecord>(
      `/api/regulatory-registry/drivers/${driverId}/lifecycle`,
      {
        body: command,
      },
    );
  }

  async updateDriverWorkState(
    driverId: string,
    command: UpdateDriverWorkStateCommand,
  ): Promise<DriverRegistryRecord> {
    return this.post<DriverRegistryRecord>(
      `/api/regulatory-registry/drivers/${driverId}/work-state`,
      {
        body: command,
      },
    );
  }

  async recordDriverLocation(
    command: DriverLocationHeartbeatCommand,
  ): Promise<{ success: true }> {
    return this.post<{ success: true }>(
      "/api/regulatory-registry/driver-location",
      { body: command },
    );
  }

  async recordDriverLocationBatch(
    request: DriverLocationHeartbeatBatchRequest,
  ): Promise<DriverLocationHeartbeatBatchResponse> {
    return this.post<DriverLocationHeartbeatBatchResponse>(
      "/api/driver/location-heartbeats/batch",
      {
        body: request,
      },
    );
  }

  async getDriverEta(
    driverId: string,
    destination: { lat: number; lng: number },
  ): Promise<DriverEtaResponse> {
    const query = new URLSearchParams({
      driverId,
      destLat: destination.lat.toString(),
      destLng: destination.lng.toString(),
    });
    return this.get<DriverEtaResponse>(
      `/api/regulatory-registry/driver-eta?${query.toString()}`,
    );
  }

  async listContracts(): Promise<VehicleContractRecord[]> {
    return this.getList<VehicleContractRecord>(
      "/api/regulatory-registry/contracts",
    );
  }

  async createContract(
    command: CreateVehicleContractCommand,
  ): Promise<VehicleContractRecord> {
    return this.post<VehicleContractRecord>(
      "/api/regulatory-registry/contracts",
      {
        body: command,
      },
    );
  }

  async listPolicies(): Promise<InsurancePolicyRecord[]> {
    return this.getList<InsurancePolicyRecord>(
      "/api/regulatory-registry/policies",
    );
  }

  async listExclusivities(): Promise<DispatchExclusivityRecord[]> {
    return this.getList<DispatchExclusivityRecord>(
      "/api/regulatory-registry/exclusivities",
    );
  }

  async updateVehicleCompliance(
    vehicleId: string,
    command: UpdateVehicleComplianceCommand,
  ): Promise<VehicleRegistryRecord> {
    return this.post<VehicleRegistryRecord>(
      `/api/regulatory-registry/vehicles/${vehicleId}/compliance`,
      {
        body: command,
      },
    );
  }

  async submitExclusivityReview(
    vehicleId: string,
    command: SubmitExclusivityReviewCommand,
  ): Promise<DispatchExclusivityRecord> {
    return this.post<DispatchExclusivityRecord>(
      `/api/regulatory-registry/exclusivities/${vehicleId}/submit-review`,
      {
        body: command,
      },
    );
  }

  async approveExclusivity(
    vehicleId: string,
    command: ApproveExclusivityCommand,
  ): Promise<DispatchExclusivityRecord> {
    return this.post<DispatchExclusivityRecord>(
      `/api/regulatory-registry/exclusivities/${vehicleId}/approve`,
      {
        body: command,
      },
    );
  }

  async rejectExclusivity(
    vehicleId: string,
    command: RejectExclusivityCommand,
  ): Promise<DispatchExclusivityRecord> {
    return this.post<DispatchExclusivityRecord>(
      `/api/regulatory-registry/exclusivities/${vehicleId}/reject`,
      {
        body: command,
      },
    );
  }

  async initiateVehicleOffboarding(
    vehicleId: string,
    command: InitiateVehicleOffboardingCommand,
  ): Promise<VehicleRegistryRecord> {
    return this.post<VehicleRegistryRecord>(
      `/api/regulatory-registry/vehicles/${vehicleId}/offboarding`,
      {
        body: command,
      },
    );
  }

  async completeVehicleDebranding(
    vehicleId: string,
    command: CompleteVehicleDebrandingCommand,
  ): Promise<VehicleRegistryRecord> {
    return this.post<VehicleRegistryRecord>(
      `/api/regulatory-registry/vehicles/${vehicleId}/offboarding/complete-debranding`,
      {
        body: command,
      },
    );
  }

  // ── W8-001E: Ops & Driver Domain ──

  async listIncidents(): Promise<IncidentRecord[]> {
    return this.getList<IncidentRecord>("/api/incidents");
  }

  async createIncident(command: CreateIncidentCommand) {
    return this.post<IncidentRecord>("/api/incidents", { body: command });
  }

  async getIncident(incidentId: string) {
    return this.get<IncidentRecord>(`/api/incidents/${incidentId}`);
  }

  async getIncidentTimeline(
    incidentId: string,
  ): Promise<IncidentTimelineEntry[]> {
    return this.getList<IncidentTimelineEntry>(
      `/api/incidents/${incidentId}/timeline`,
    );
  }

  async updateIncident(incidentId: string, command: UpdateIncidentCommand) {
    return this.patch(`/api/incidents/${incidentId}`, { body: command });
  }

  async submitDriverSosEvent(
    command: SubmitDriverSosEventCommand,
    options?: {
      headers?: Record<string, string>;
    },
  ): Promise<SubmitDriverSosEventResult & { actionReceipt?: ActionReceipt }> {
    return this.post<
      SubmitDriverSosEventResult & { actionReceipt?: ActionReceipt }
    >("/api/driver/sos-events", {
      body: command,
      ...(options?.headers ? { headers: options.headers } : {}),
    });
  }

  async linkIncidentToComplaint(incidentId: string, complaintCaseNo: string) {
    return this.post<IncidentRecord>(
      `/api/incidents/${encodeURIComponent(incidentId)}/link-complaint`,
      { body: { complaintCaseNo } },
    );
  }

  async createIncidentFromDispatchException(
    command: CreateIncidentFromDispatchExceptionCommand,
  ) {
    return this.post<IncidentRecord>("/api/incidents/from-dispatch-exception", {
      body: command,
    });
  }

  async recordServiceRecoveryAction(
    incidentId: string,
    command: RecordServiceRecoveryActionCommand,
  ) {
    return this.post<ServiceRecoveryActionRecord>(
      `/api/incidents/${encodeURIComponent(incidentId)}/service-recovery`,
      { body: command },
    );
  }

  async getServiceRecoveryActions(
    incidentId: string,
  ): Promise<ServiceRecoveryActionRecord[]> {
    return this.getList<ServiceRecoveryActionRecord>(
      `/api/incidents/${encodeURIComponent(incidentId)}/service-recovery`,
    );
  }

  async listMaintenance(vehicleId?: string): Promise<MaintenanceRecord[]> {
    const path = vehicleId
      ? `/api/maintenance?vehicleId=${encodeURIComponent(vehicleId)}`
      : "/api/maintenance";
    return this.getList<MaintenanceRecord>(path);
  }

  async createMaintenance(
    command: CreateMaintenanceRecordCommand,
  ): Promise<ActionReceipt> {
    return this.post<ActionReceipt>("/api/maintenance", { body: command });
  }

  async getMaintenance(maintenanceId: string) {
    return this.get(`/api/maintenance/${maintenanceId}`);
  }

  async updateMaintenance(
    maintenanceId: string,
    command: UpdateMaintenanceRecordCommand,
  ): Promise<ActionReceipt> {
    return this.patch<ActionReceipt>(`/api/maintenance/${maintenanceId}`, {
      body: command,
    });
  }

  async deleteMaintenance(maintenanceId: string) {
    return this.delete(`/api/maintenance/${maintenanceId}`);
  }

  async listShifts(driverId?: string): Promise<ShiftRecord[]> {
    const path = driverId
      ? `/api/shift-attendance/shifts?driverId=${encodeURIComponent(driverId)}`
      : "/api/shift-attendance/shifts";
    return this.getList<ShiftRecord>(path);
  }

  async listAttendance(driverId?: string): Promise<AttendanceRecord[]> {
    const path = driverId
      ? `/api/shift-attendance/attendance?driverId=${encodeURIComponent(driverId)}`
      : "/api/shift-attendance/attendance";
    return this.getList<AttendanceRecord>(path);
  }

  async clockIn(command: ClockInCommand): Promise<ShiftRecord> {
    return this.post<ShiftRecord>("/api/shift-attendance/clock-in", {
      body: command,
    });
  }

  async clockOut(command: ClockOutCommand): Promise<ShiftRecord> {
    return this.post<ShiftRecord>("/api/shift-attendance/clock-out", {
      body: command,
    });
  }

  async getDriverSettings(driverId: string) {
    return this.get(`/api/driver-settings/${driverId}`);
  }

  async updateDriverSettings(driverId: string, command: any) {
    return this.patch(`/api/driver-settings/${driverId}`, { body: command });
  }

  async getDriverProfile(): Promise<DriverProfileRecord> {
    return this.get<DriverProfileRecord>("/api/driver/profile");
  }

  async createDriverProfile(
    command: CreateDriverProfileCommand,
  ): Promise<DriverProfileRecord> {
    return this.post<DriverProfileRecord>("/api/driver/profile", {
      body: command,
    });
  }

  async updateDriverProfile(
    command: UpdateDriverProfileCommand,
  ): Promise<DriverProfileRecord> {
    return this.patch<DriverProfileRecord>("/api/driver/profile", {
      body: command,
    });
  }

  async registerDriverDevice(
    command: RegisterDriverDeviceCommand,
  ): Promise<DriverDeviceProvisioningSession> {
    return this.post<DriverDeviceProvisioningSession>(
      "/api/auth/driver/device/register",
      {
        body: command,
      },
    );
  }

  async refreshDriverDeviceSession(
    command: RefreshDriverDeviceSessionCommand,
  ): Promise<DriverDeviceProvisioningSession> {
    return this.post<DriverDeviceProvisioningSession>(
      "/api/auth/driver/device/refresh",
      {
        body: command,
      },
    );
  }

  async revokeDriverDeviceBinding(
    command: RevokeDriverDeviceBindingCommand,
  ): Promise<{
    bindingId: string;
    deviceId: string;
    driverId: string;
    revokedAt: string;
  }> {
    return this.post("/api/auth/driver/device/revoke", {
      body: command,
    });
  }

  // ============================================================================
  // System Remediation (SR-CONTRACT-001): Driver Leave Workflow
  // ============================================================================

  async createDriverLeave(
    command: CreateDriverLeaveCommand,
    options?: RequestOptions,
  ): Promise<DriverLeaveRecord> {
    return this.post<DriverLeaveRecord>("/api/driver-leave/requests", {
      ...options,
      body: command,
    });
  }

  async listDriverLeaves(
    query?: DriverLeaveQueryFilter,
    options?: RequestOptions,
  ): Promise<ApiListData<DriverLeaveRecord>> {
    const params = new URLSearchParams();
    if (query?.driverId) params.set("driverId", query.driverId);
    if (query?.status) params.set("status", query.status);
    if (query?.startTimeFrom) params.set("startTimeFrom", query.startTimeFrom);
    if (query?.endTimeTo) params.set("endTimeTo", query.endTimeTo);
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<DriverLeaveRecord>>(
      `/api/driver-leave/requests${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async listDriverLeavesEnvelope(
    query?: DriverLeaveQueryFilter,
    options?: RequestOptions,
  ): Promise<ApiSuccessEnvelope<ApiListData<DriverLeaveRecord>>> {
    const params = new URLSearchParams();
    if (query?.driverId) params.set("driverId", query.driverId);
    if (query?.status) params.set("status", query.status);
    if (query?.startTimeFrom) params.set("startTimeFrom", query.startTimeFrom);
    if (query?.endTimeTo) params.set("endTimeTo", query.endTimeTo);
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.getEnvelope<ApiListData<DriverLeaveRecord>>(
      `/api/driver-leave/requests${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async withdrawDriverLeave(
    leaveId: string,
    command?: WithdrawDriverLeaveCommand,
    options?: RequestOptions,
  ): Promise<DriverLeaveRecord> {
    return this.post<DriverLeaveRecord>(
      `/api/driver-leave/requests/${encodeURIComponent(leaveId)}/withdraw`,
      {
        ...options,
        body: command ?? {},
      },
    );
  }

  async reviewDriverLeave(
    leaveId: string,
    command: ReviewDriverLeaveCommand,
    options?: RequestOptions,
  ): Promise<DriverLeaveRecord> {
    return this.post<DriverLeaveRecord>(
      `/api/driver-leave/requests/${encodeURIComponent(leaveId)}/review`,
      {
        ...options,
        body: command,
      },
    );
  }

  // ============================================================================
  // System Remediation (SR-CONTRACT-001): Driver Academy & Fleet Training
  // ============================================================================

  async listAcademyCourses(
    query?: { page?: number; pageSize?: number },
    options?: RequestOptions,
  ): Promise<ApiListData<AcademyCourseSummary>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<AcademyCourseSummary>>(
      `/api/driver-academy/courses${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async getAcademyCourse(
    courseId: string,
    options?: RequestOptions,
  ): Promise<AcademyCourseDetail> {
    return this.get<AcademyCourseDetail>(
      `/api/driver-academy/courses/${encodeURIComponent(courseId)}`,
      options,
    );
  }

  async submitQuiz(
    courseId: string,
    command: QuizSubmissionCommand,
    options?: RequestOptions,
  ): Promise<QuizResultRecord> {
    return this.post<QuizResultRecord>(
      `/api/driver-academy/courses/${encodeURIComponent(courseId)}/quiz/submit`,
      {
        ...options,
        body: command,
      },
    );
  }

  async listDriverTrainingRecords(
    query?: { page?: number; pageSize?: number },
    options?: RequestOptions,
  ): Promise<ApiListData<DriverTrainingRecord>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<DriverTrainingRecord>>(
      `/api/driver-academy/records${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async getDriverQuizAttempt(
    courseId: string,
    attemptId: string,
    options?: RequestOptions,
  ): Promise<DriverQuizAttemptDetail> {
    return this.get<DriverQuizAttemptDetail>(
      `/api/driver-academy/courses/${encodeURIComponent(courseId)}/attempts/${encodeURIComponent(attemptId)}`,
      options,
    );
  }

  async getFleetTrainingSummary(
    options?: RequestOptions,
  ): Promise<FleetTrainingView> {
    return this.get<FleetTrainingView>(
      "/api/fleet-partner/training/summary",
      options,
    );
  }

  async listFleetDriverRoster(
    query?: { page?: number; pageSize?: number },
    options?: RequestOptions,
  ): Promise<ApiListData<FleetDriverRosterItem>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<FleetDriverRosterItem>>(
      `/api/fleet-partner/training/roster${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async getFleetDriverQuizAttempt(
    driverId: string,
    attemptId: string,
    options?: RequestOptions,
  ): Promise<DriverQuizAttemptDetail> {
    return this.get<DriverQuizAttemptDetail>(
      `/api/fleet-partner/training/drivers/${encodeURIComponent(driverId)}/attempts/${encodeURIComponent(attemptId)}`,
      options,
    );
  }

  // ============================================================================
  // System Remediation (SR-CONTRACT-001): Host Vehicle Restricted Projection
  // ============================================================================

  async listHostVehicles(
    query?: { page?: number; pageSize?: number },
    options?: RequestOptions,
  ): Promise<ApiListData<HostVehicleSummary>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<HostVehicleSummary>>(
      `/api/host/vehicles${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async getHostVehicleEarnings(
    vehicleId: string,
    query?: { month?: string },
    options?: RequestOptions,
  ): Promise<HostVehicleEarningsSummary> {
    const params = new URLSearchParams();
    if (query?.month) params.set("month", query.month);
    const qs = params.toString();
    return this.get<HostVehicleEarningsSummary>(
      `/api/host/vehicles/${encodeURIComponent(vehicleId)}/earnings${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async listHostVehicleMaintenance(
    vehicleId: string,
    query?: { page?: number; pageSize?: number },
    options?: RequestOptions,
  ): Promise<ApiListData<HostVehicleMaintenanceItem>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<HostVehicleMaintenanceItem>>(
      `/api/host/vehicles/${encodeURIComponent(vehicleId)}/maintenance${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async listHostVehicleTrips(
    vehicleId: string,
    query?: { page?: number; pageSize?: number },
    options?: RequestOptions,
  ): Promise<ApiListData<HostVehicleTripItem>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<HostVehicleTripItem>>(
      `/api/host/vehicles/${encodeURIComponent(vehicleId)}/trips${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  async listHostVehicleCases(
    vehicleId: string,
    query?: { page?: number; pageSize?: number },
    options?: RequestOptions,
  ): Promise<ApiListData<HostVehicleCaseItem>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<HostVehicleCaseItem>>(
      `/api/host/vehicles/${encodeURIComponent(vehicleId)}/cases${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  // ===========================================================================
  // SR-PARTNER-NOTIFY-UI-20260917
  // ===========================================================================

  public async getPartnerEntryNotificationBinding(
    entrySlug: string,
    options?: RequestOptions,
  ): Promise<PartnerEntryNotificationBinding> {
    return this.get<PartnerEntryNotificationBinding>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/notification-binding`,
      options,
    );
  }

  public async updatePartnerEntryNotificationBinding(
    entrySlug: string,
    command: UpdatePartnerEntryNotificationBindingCommand,
    options?: RequestOptions,
  ): Promise<PartnerEntryNotificationBinding> {
    return this.put<PartnerEntryNotificationBinding>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/notification-binding`,
      { ...options, body: command },
    );
  }

  public async testPartnerEntryNotificationBinding(
    entrySlug: string,
    options?: RequestOptions,
  ): Promise<import("@drts/contracts").PartnerNotificationDispatchOutcome> {
    return this.post<
      import("@drts/contracts").PartnerNotificationDispatchOutcome
    >(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/notification-binding/test`,
      options,
    );
  }

  public async enablePartnerEntryNotificationBinding(
    entrySlug: string,
    expectedVersion: number,
    options?: RequestOptions,
  ): Promise<PartnerEntryNotificationBinding> {
    return this.post<PartnerEntryNotificationBinding>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/notification-binding/enable`,
      { ...options, body: { expectedVersion } },
    );
  }

  public async disablePartnerEntryNotificationBinding(
    entrySlug: string,
    expectedVersion: number,
    options?: RequestOptions,
  ): Promise<PartnerEntryNotificationBinding> {
    return this.post<PartnerEntryNotificationBinding>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/notification-binding/disable`,
      { ...options, body: { expectedVersion } },
    );
  }

  public async listPartnerNotificationDeliveries(
    entrySlug: string,
    query?: PartnerNotificationDeliveryQuery,
    options?: RequestOptions,
  ): Promise<ApiListData<PartnerNotificationDeliveryRecord>> {
    const params = new URLSearchParams();
    if (query?.page !== undefined) params.set("page", String(query.page));
    if (query?.pageSize !== undefined)
      params.set("pageSize", String(query.pageSize));
    const qs = params.toString();
    return this.get<ApiListData<PartnerNotificationDeliveryRecord>>(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/notification-deliveries${qs ? `?${qs}` : ""}`,
      options,
    );
  }

  public async retryPartnerNotificationDelivery(
    entrySlug: string,
    outboxId: string,
    options?: RequestOptions,
  ): Promise<import("@drts/contracts").PartnerNotificationRequeueOutcome> {
    return this.post<
      import("@drts/contracts").PartnerNotificationRequeueOutcome
    >(
      `/api/platform-admin/partner-entries/${encodeURIComponent(entrySlug)}/notification-deliveries/${encodeURIComponent(outboxId)}/retry`,
      options,
    );
  }
}

/**
 * Factory helpers for callers that still rely on bootstrap header auth.
 */
export function createTenantClient(
  baseUrl: string,
  tenantId: string,
  actorId: string,
): ApiClient {
  return new ApiClient({
    baseUrl,
    defaultHeaders: {
      "x-actor-type": "tenant_admin",
      "x-actor-id": actorId,
      "x-realm": "tenant",
      "x-tenant-id": tenantId,
    },
  });
}

export function createOpsClient(baseUrl: string, actorId: string): ApiClient {
  return new ApiClient({
    baseUrl,
    defaultHeaders: {
      "x-actor-type": "ops_user",
      "x-actor-id": actorId,
      "x-realm": "ops",
    },
  });
}

export function createDriverClient(
  baseUrl: string,
  driverId: string,
  options?: Pick<ApiClientConfig, "fetch" | "timeout">,
): ApiClient {
  return new ApiClient({
    ...options,
    baseUrl,
    defaultHeaders: {
      "x-actor-type": "driver_user",
      "x-actor-id": driverId,
      "x-realm": "driver",
    },
  });
}

export function createDriverBearerClient(
  baseUrl: string,
  accessToken: string,
  options?: Pick<ApiClientConfig, "fetch" | "timeout">,
): ApiClient {
  return new ApiClient({
    ...options,
    baseUrl,
    defaultHeaders: {
      Authorization: `Bearer ${accessToken}`,
    },
  });
}

export function createBearerClient(
  baseUrl: string,
  accessToken: string,
  defaultHeaders?: Record<string, string>,
): ApiClient {
  return new ApiClient({
    baseUrl,
    defaultHeaders: {
      Authorization: `Bearer ${accessToken}`,
      ...defaultHeaders,
    },
  });
}

export function createTenantBearerClient(
  baseUrl: string,
  accessToken: string,
  tenantId: string,
): ApiClient {
  return createBearerClient(baseUrl, accessToken, {
    "x-tenant-id": tenantId,
    "x-realm": "tenant",
  });
}

export function createFleetPartnerPortalClient(
  baseUrl: string,
  fleetPartnerId: string,
  defaultHeaders?: Record<string, string>,
): ApiClient {
  return new ApiClient({
    baseUrl,
    defaultHeaders: {
      "x-fleet-partner-id": fleetPartnerId,
      "x-realm": "partner",
      ...defaultHeaders,
    },
  });
}

export function createPublicClient(
  baseUrl: string,
  options?: Pick<ApiClientConfig, "fetch" | "timeout">,
): ApiClient {
  return new ApiClient({ ...options, baseUrl });
}

export function createPlatformAdminClient(
  baseUrl: string,
  actorId: string,
  options?: Pick<ApiClientConfig, "pathTransform" | "timeout">,
): ApiClient {
  return new ApiClient({
    baseUrl,
    defaultHeaders: {
      "x-actor-type": "platform_admin",
      "x-actor-id": actorId,
      "x-realm": "platform",
    },
    ...(options?.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options?.pathTransform ? { pathTransform: options.pathTransform } : {}),
  });
}

export function createHostClient(
  baseUrl: string,
  partnerId: string,
  defaultHeaders?: Record<string, string>,
): ApiClient {
  return new ApiClient({
    baseUrl,
    defaultHeaders: {
      "x-actor-type": "ops_user",
      "x-realm": "partner",
      "x-partner-id": partnerId,
      ...defaultHeaders,
    },
  });
}
export type {
  VoiceSession,
  VoiceDraft,
  VoiceDraftSlot,
  VoiceDraftRevision,
  VoiceProof,
  SpeechVoiceProof,
  DtmfVoiceProof,
  VoiceProofUnion,
  VoiceReceipt,
  VoiceReceiptStatus,
  VoicePendingReceipt,
  VoiceSucceededReceipt,
  VoiceRejectedReceipt,
  VoiceReceiptRecord,
  VoicePendingReceiptRecord,
  VoiceSucceededReceiptRecord,
  VoiceRejectedReceiptRecord,
  VoiceActionKeyRecord,
  VoiceCallback,
  VoiceCallbackStatus,
  VoiceCallbackTerminalStatus,
  VoiceCallbackAttempt,
  VoiceCallbackAttemptOutcome,
  VoiceControlCutoff,
  VoiceSpeechEvidence,
  VoiceDtmfEvidence,
  BookingActor,
  BookingActorType,
  VoiceAgentBookingActor,
  HumanBookingActor,
  VoiceCapability,
  VoiceCapabilityScope,
  VoiceCapabilityTokenClaims,
  VoiceCapabilityClaims,
  VoiceCapabilityTokenEnvelope,
  VoiceErrorCode,
  VoiceScopeProfile,
  VoiceDialogState,
  VoiceMediaState,
  VoiceControlOwner,
  VoiceCommitStatus,
  VoiceRecordingState,
  VoiceConfirmationState,
  VoiceOutcome,
  SpeechProof,
  DtmfProof,
  TenantBookingDateField,
  TenantBookingListQuery,
  TenantBookingsPageRecord,
  DEFAULT_PRODUCT_TIMEZONE,
  convertCalendarRangeToInstantRange,
  isIso8601InstantWithTimezone,
} from "@drts/contracts";

export * from "./system-remediation";
export * from "./remittance-proof";
export * from "./platform-adapter-registry";
export { ApiClient as DrtsApiClient };
export { PAX_REVIEW_STOPS, PAX_REVIEW_TRACK } from "./review-demo";
