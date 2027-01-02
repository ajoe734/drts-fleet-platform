import type {
  PartnerOrderReadRecord,
  PartnerOrderProgressRecord,
} from "@drts/contracts";
import type { TenantMasterDirectoryContext } from "../tenant-partner/tenant-partner.repository";
import {
  PASSENGER_FEE_DISCLOSURE_VERSION,
  PASSENGER_FEE_CONTENT_HASH,
  type ReferralFeeOwner,
  type ReferralFeeStatus,
  type AcknowledgeReferralFeesCommand,
} from "@drts/contracts";
import type {
  SubmitReferralPassengerComplaintCommand,
  ReferralPassengerComplaintSubmission,
} from "@drts/contracts";
import { PassengerFareRepository } from "../passenger-app/fare/passenger-fare.repository";
import { estimateFare } from "../passenger-app/fare/fare.engine";
import { ComplaintService } from "../complaint/complaint.service";
import {
  InjectMaskedCallPort,
  type MaskedCallPort,
} from "../multi-taxi/masked-call.port";
import {
  computeTwoCalendarYearRetentionFloorIso,
  MultiTaxiRepository,
  type StoredMultiTaxiTripOperationalRecord,
} from "../multi-taxi/multi-taxi.repository";
import { resolveOrderPartnerNotificationRoute } from "../tenant-partner/order-partner-notification-route";
import { PartnerUserIdentityLinkRepository } from "../tenant-partner/partner-user-identity-link.repository";
import { PartnerNotificationNavigationRepository } from "../tenant-partner/partner-notification-navigation.repository";
import { OwnedAutonomousDispatchExecutorService } from "./owned-autonomous-dispatch-executor.service";
import {
  applyVoiceBookingQualification,
  type QualifiedVoiceBookingSnapshot,
} from "./voice-booking-qualification";
import { assertAutonomousServiceArea } from "../service-area/autonomous-service-area";
import {
  bookingRequirementFailures,
  validateBookingRequirements,
} from "../vehicle-eligibility/booking-requirements";
import { createHash, randomUUID } from "node:crypto";

import { generateDeterministicUuid } from "../../common/durable-identity";

import {
  HttpStatus,
  Inject,
  Injectable,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnModuleDestroy,
  Logger,
  OnModuleInit,
  Optional,
  forwardRef,
} from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";

import type {
  ActualTripFareBreakdown,
  PartnerOrderReceiptRecord,
  PassengerRideContactOption,
  PassengerServiceSelection,
  VehicleForm,
  PassengerContactUnavailableReason,
  DriverDeclaredSurnameSnapshot,
  DriverTaskStatus,
  AddressPayload,
  ApplyManualFareOverrideCommand,
  ApproveTenantBookingApprovalRequestCommand,
  AuditLogRecord,
  IdentityContext,
  CallRecordingState,
  ComplianceGateRecord,
  ComplianceGateState,
  CompletionProofBundle,
  ConsumerNotificationOutboxRecord,
  AutonomousDispatchOfferResult,
  AutonomousDispatchTimeoutCommand,
  AssignDispatchCommand,
  BookingRecord,
  CancelOwnedOrderCommand,
  CreateCallCenterOrderCommand,
  CreateMultiTaxiRideCommand,
  CreateOwnedOrderCommand,
  CreateTenantBookingCommand,
  DispatchAssignmentRecord,
  DispatchAttemptRecord,
  DispatchCandidate,
  DispatchQueueEligibilityReasonCode,
  DispatchQueueEntryReadRecord,
  DispatchQueueEntryReason,
  DispatchQueueFamily,
  DispatchJobRecord,
  DispatchOrderCommand,
  DispatchSemantics,
  DispatchTraceLogRecord,
  DriverAcceptTaskCommand,
  DriverArrivedPickupCommand,
  DriverCompleteTaskCommand,
  DriverDepartTaskCommand,
  DriverRatingSummary,
  DriverRejectTaskCommand,
  DriverStartTaskCommand,
  DriverTaskRecord,
  EtaSnapshot,
  EscalateTenantBookingApprovalRequestCommand,
  ApproveExceptionOverrideCommand,
  ExceptionHoldRecord,
  ExceptionHoldReasonCode,
  FareQuoteAnomaly,
  FareQuoteAnomalySnapshot,
  FulfillmentSegmentRecord,
  MoneyAmount,
  MultiTaxiOperatingAuthorizationRecord,
  OverrideRequestRecord,
  PassengerDisclosureChannel,
  PassengerDisclosureRequirementSnapshot,
  RejectExceptionOverrideCommand,
  RejectTenantBookingApprovalRequestCommand,
  RecordPassengerAcknowledgementCommand,
  RequestExceptionOverrideCommand,
  NoSupplyEscalationAction,
  OwnedOrderRecord,
  PartnerChannelEntryRecord,
  PassengerDispatchDisclosureSnapshot,
  PassengerRideTracking,
  PassengerRideDropoffRouteEstimate,
  DriverTrackingStatus,
  PassengerBookingFareDisclosure,
  PassengerProfile,
  QueueCheckInCommand,
  QueueCheckOutCommand,
  QueueEntryRecord,
  ReassignDispatchCommand,
  RedispatchOrderCommand,
  ReservationHoldStatus,
  ResolveExceptionHoldCommand,
  SandboxBillingTreatmentRecord,
  TenantApprovalEvaluationInputSnapshot,
  TenantApprovalEvaluationResult,
  TenantBookingApprovalRequestRecord,
  TenantBookingApprovalState,
  UpdateTenantBookingCommand,
  GeoPoint,
  GeoCoordinateProvenance,
  GeoResolutionSurface,
  OwnedOrderSpatialAuditSnapshot,
  OwnedOrderSpatialAuditReason,
  OwnedOrderSpatialAuditStopSnapshot,
  ServiceAreaEvaluationResult,
  ServiceProductType,
  DispatchQueueMode,
  RuntimeProfileCode,
  RouteFareDisclosureSnapshot,
  CancelReferralPassengerTripCommand,
  CreateReferralPassengerBookingCommand,
  ReferralPassengerQuoteCommand,
  ReferralPassengerFareQuoteRecord,
  ReferralPassengerFareQuote,
  ReferralBookingIntent,
  ReferralPassengerRatingResult,
  ReferralPassengerActiveTripResult,
  ReferralPassengerCancellationWindow,
  ReferralPassengerHistoryItem,
  ReferralPassengerReceipt,
  SubmitReferralPassengerRatingCommand,
  TenantBookingDateField,
  TenantBookingListQuery,
  TenantBookingsPageRecord,
} from "@drts/contracts";

import {
  BOOKING_STATUSES,
  DEFAULT_PRODUCT_TIMEZONE,
  OWNED_ORDER_STATUSES,
  isIso8601InstantWithTimezone,
  PLATFORM_CURRENCY,
  normalisePlatformCurrency,
  QUEUE_ENTRY_POLICY_MAP,
  RESERVATION_HOLD_VALID_TRANSITIONS,
  hasAddressCoordinateProvenance,
  hasAddressCoordinates,
} from "@drts/contracts";

import { DRIVER_TASK_TRANSITIONS } from "@drts/contracts";

import { GeoService } from "../geo/geo.service";

import { ApiRequestError } from "../../common/api-envelope";
import type { BootstrapRequestIdentity } from "../../common/auth";
import {
  type ExecuteIdempotentOptions,
  IdempotencyRepository,
  IdempotencyService,
} from "../../common/idempotency";
import { OpsDispatchEventsService } from "../../common/ops-dispatch-events.service";
import { resolvePassengerSubjectRef } from "../../common/sensitive-data-policy";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  CallcenterService,
  type PhoneSessionWrite,
} from "../callcenter/callcenter.service";
import { FareAnomalyService } from "../product-rule/fare-anomaly.service";
import {
  OwnedMobilityRepository,
  type OpenOrRecentWindow,
  OwnedOrderDuplicateVoiceLinkError,
  OwnedOrderVersionConflictError,
  DispatchResourceReservationConflictError,
  type DriverCompletionOutboxClaimResult,
  type DriverCompletionOutboxEffectType,
  type DriverCompletionOutboxRecord,
  type DriverTaskCompletionBundleRecord,
  type OwnedMobilityQueryExecutor,
  type OwnedOrderActionContext,
  type PartnerBookingListScope,
} from "./owned-mobility.repository";
import { driverCredentialExpiryMs } from "../regulatory-registry/driver-credential-expiry";
import { RegulatoryRegistryService } from "../regulatory-registry/regulatory-registry.service";
import type { MatchingSuppressionScopeTarget } from "../incident/driver-ops-instruction";
import { SandboxDispatchGateService } from "../sandbox-dispatch-gate/sandbox-dispatch-gate.service";
import { VoiceBookingRepository } from "../voice-booking/voice-booking.repository";
import { resolveVoiceOrderFence } from "../voice-booking/voice-order-fence";
import {
  TenantPartnerService,
  type TenantQuotaConsumptionCommitResult,
  type TenantApprovalCommandContext,
} from "../tenant-partner/tenant-partner.service";
import {
  installTenantQuotaRelease,
  releaseTenantQuota,
  prepareTenantQuotaRelease,
  applyCommittedQuotaRelease,
} from "../tenant-partner/tenant-quota-ledger";

installTenantQuotaRelease(TenantPartnerService);
import { VehicleEligibilityService } from "../vehicle-eligibility/vehicle-eligibility.service";
import { SandboxFallbackCostPolicyResolverService } from "../billing-settlement/sandbox-fallback-cost-policy-resolver.service";
import { RuntimeEligibilityEvaluator } from "../vehicle-eligibility/runtime-eligibility-evaluator.service";
import { ServiceAreaService } from "../service-area/service-area.service";
import { ShiftAttendanceService } from "../shift-attendance/shift-attendance.service";
import { occupiedTaskStatuses } from "../driver-settings/driver-acceptance-lock";
import { lockAndCheckForwardedTrip } from "../forwarder/forwarder.repository";
import { ForwarderService } from "../forwarder/forwarder.service";
import {
  OwnedAutoAcceptCommand,
  lockOwnedAvailability,
} from "../driver-settings/owned-auto-accept";
import {
  DriverSettingsService,
  recordDriverTaskNotification,
} from "../driver-settings/driver-settings.service";
import {
  lockDispatchLocation,
  withinOwnedDispatchRadius,
} from "../driver-settings/owned-dispatch-radius";
import { PlatformPresenceService } from "../platform-presence/platform-presence.service";
import { DriverProofPushDispatcher } from "./driver-proof-push.dispatcher";
import { DriverTaskOfferPushDispatcher } from "./driver-task-offer-push.dispatcher";
import {
  OWNED_MOBILITY_MULTI_TAXI_TRIP_COMPLETED_EVENT,
  OWNED_MOBILITY_TRIP_COMPLETED_EVENT,
  type OwnedMobilityMultiTaxiTripCompletedEvent,
  type OwnedMobilityTripCompletedEvent,
} from "./owned-mobility-events";
import { OwnedMobilityTaskEventsService } from "./owned-mobility-task-events.service";
import { ServiceProductService } from "../service-product/service-product.service";
import { FleetPartnerRepository } from "../fleet-partner/fleet-partner.repository";
import { RegulatoryRegistryRepository } from "../regulatory-registry/regulatory-registry.repository";
import { PaymentMethodService } from "../passenger-app/payment/payment-method.service";
import type { CertificateE04Snapshot } from "../certificate-support/certificate-support.types";
import type { MessageEvent } from "@nestjs/common";
import { EMPTY, type Observable } from "rxjs";

type DispatchTimeoutOptions = {
  targetAssignmentId?: string;
  retryOffer?: AutonomousDispatchTimeoutCommand;
  matchingTimer?: { jobId: string; cutoffMs: number };
};

type DispatchOrderOptions = {
  required?: boolean;
  /** Only the server-side executor starts an offer round with the job. */
  autonomous?: boolean;
};

type DeferredVoiceOrderProjection = {
  order: OwnedOrderRecord;
  finalize: () => Promise<void>;
};

type VoiceOrderMutationPreparer<TResult> = (
  current: OwnedOrderRecord,
  currentVersion: number,
) => { order: OwnedOrderRecord; result: TResult };

type TenantBookingResult = {
  orderId: string;
  bookingId: string;
  serviceBucket: "business_dispatch";
  businessDispatchSubtype: NonNullable<
    OwnedOrderRecord["businessDispatchSubtype"]
  >;
  dispatchSemantics: "reservation";
  status: OwnedOrderRecord["status"];
  replayed: boolean;
  feeConfirmation?:
    | import("@drts/contracts").ReferralOrderFeeConfirmation
    | null;
};

const REFERRAL_PASSENGER_CANCEL_WINDOW_MS = 2 * 60_000;

type PartnerBookingContext = {
  partnerId: string;
  partnerProgramId: string;
  partnerEntrySlug: string;
  eligibilityMode: "none" | "bank_card_inline" | "reference_required";
  eligibilityVerificationId: string | null;
  issuerAuthorizationRef: string | null;
  benefitReference: string | null;
};

type CallRecordingAttachmentEvent = {
  callId: string;
  recordingId: string;
  providerRecordingRef: string | null;
  recordingUrl: string | null;
  startedAt: string | null;
  endedAt: string | null;
  agentId: string | null;
  requestId?: string;
  write?: PhoneSessionWrite;
};

export type OwnedMobilityReportingSnapshot = {
  orders: OwnedOrderRecord[];
  dispatchJobs: DispatchJobRecord[];
  dispatchAssignments: DispatchAssignmentRecord[];
  driverTasks: DriverTaskRecord[];
  dispatchTraceLogs: DispatchTraceLogRecord[];
};

type CallRecordingStateChangeEvent = {
  callId: string;
  linkedOrderId: string;
  recordingState: CallRecordingState;
  recordingId: string | null;
  providerRecordingRef: string | null;
  recordingUrl: string | null;
  startedAt: string | null;
  endedAt: string | null;
  agentId: string | null;
  requestId?: string;
  write?: PhoneSessionWrite;
};

type MaybePromise<T> = T | Promise<T>;

/** Commit account ownership and access before exposing a new order. */
export type MultiTaxiCreationCommit = (
  order: OwnedOrderRecord,
  persistOrder: (executor: OwnedMobilityQueryExecutor) => Promise<void>,
) => Promise<void>;

type DispatchAssignmentBundle = {
  order: OwnedOrderRecord;
  dispatchJob: DispatchJobRecord;
  assignment: DispatchAssignmentRecord;
  task: DriverTaskRecord;
  dispatchAttempt: DispatchAttemptRecord;
  traceLogs: DispatchTraceLogRecord[];
  passengerDisclosureSnapshot: PassengerDispatchDisclosureSnapshot | null;
  consumerNotificationOutbox: ConsumerNotificationOutboxRecord | null;
};

type DispatchAssignmentResult = {
  assignmentId: string;
  status: DispatchAssignmentRecord["status"];
  taskId: string;
};

type DriverTaskCompletionCommitResult = {
  order: OwnedOrderRecord;
  assignment: DispatchAssignmentRecord;
  task: DriverTaskRecord;
  traceLog: DispatchTraceLogRecord;
  quotaConsumption: TenantQuotaConsumptionCommitResult | null;
  outcome: "completed" | "proof_pending";
  errorToThrow: ApiRequestError | null;
  proofPendingTransitionOccurredAt?: string | null;
  certificateEvent?: OwnedMobilityMultiTaxiTripCompletedEvent | null;
};

type DriverTaskCompletionTransactionResult =
  | {
      outcome: "replayed";
      bundle: DriverTaskCompletionBundleRecord;
    }
  | {
      outcome: "committed";
      committed: DriverTaskCompletionCommitResult;
    };

type AuditEntryInput = Omit<
  AuditLogRecord,
  "auditId" | "createdAt" | "requestId"
> & { auditId?: string };

type DriverCompletionOutboxPayload =
  | {
      effectType: "tenant_order_completed_webhook";
      tenantId: string;
      payload: {
        eventType: "order.created" | "order.cancelled" | "order.completed";
        occurredAt: string;
        data: Record<string, unknown>;
      };
    }
  | {
      effectType: "owned_mobility_trip_completed";
      event: OwnedMobilityTripCompletedEvent;
    }
  | {
      effectType: "multi_taxi_certificate";
      event: OwnedMobilityMultiTaxiTripCompletedEvent;
    }
  | {
      effectType: "completion_audit_bundle";
      audits: AuditEntryInput[];
      requestId: string | null;
    }
  | {
      effectType: "driver_task_updated";
      task: DriverTaskRecord;
      order: OwnedOrderRecord;
      requestId: string | null;
      eventId: string;
      correlationId: string;
    }
  | {
      effectType: "ops_dispatch_job_updated";
      orderId: string;
      dispatchJob: DispatchJobRecord;
      requestId: string | null;
      eventId: string;
      correlationId: string;
    };

type CreateDispatchAssignmentOptions = {
  dispatchAttemptSequence?: number;
  /**
   * SD §7.6: when a reassign supersedes an existing assignment, its shared
   * driver+vehicle reservation must be released in the same transaction
   * that reserves the new driver/vehicle -- otherwise the old reservation's
   * unique-occupation row can block the new one, or a moment exists where
   * neither the old nor the new assignment holds the resource.
   */
  previousAssignmentId?: string;
};

type MultiTaxiCallContext = {
  callId: string;
  recordingId: string | null;
  notes: string | null;
};

type QueueRuntimeContext = {
  runtimeProfileCode: RuntimeProfileCode;
  queueMode: DispatchQueueMode;
  operatingAuthorizationId: string | null;
};

type QueueRegistryProjection = {
  authorityAvailable: boolean;
  driversById: Map<string, { driverId: string; name: string }>;
  pairsByVehicleId: Map<string, { vehicleId: string; driverId: string }>;
  vehiclesById: Map<
    string,
    {
      vehicleId: string;
      plateNo: string;
      operatingArea: string;
    }
  >;
};

type ServiceAreaGateResolution = {
  serviceProductType: ServiceProductType | null;
  pickup: GeoPoint | null;
  dropoff: GeoPoint | null;
  missingItems: string[];
  evaluation: ServiceAreaEvaluationResult | null;
};

type SpatialAuditContext = {
  actorId: string | null;
  actorType: AuditLogRecord["actorType"];
  surface: GeoResolutionSurface;
};

const BOOKING_RULES: Record<
  NonNullable<OwnedOrderRecord["businessDispatchSubtype"]>,
  {
    modifiableMinutes: number;
    cancelableMinutes: number;
    confirmationWindowMinutes: number;
  }
> = {
  enterprise_dispatch: {
    modifiableMinutes: 30,
    cancelableMinutes: 30,
    confirmationWindowMinutes: 30,
  },
  credit_card_airport_transfer: {
    modifiableMinutes: 60,
    cancelableMinutes: 60,
    confirmationWindowMinutes: 60,
  },
  insurance_replacement_vehicle: {
    modifiableMinutes: 120,
    cancelableMinutes: 120,
    confirmationWindowMinutes: 120,
  },
  travel_agency_transfer: {
    modifiableMinutes: 90,
    cancelableMinutes: 90,
    confirmationWindowMinutes: 90,
  },
};

const ORDINARY_TAXI_RESERVATION_CONFIRMATION_WINDOW_MINUTES = 30;

type ReferralBookingOptions = {
  required?: boolean;
  isImmediateReferral?: boolean;
  writeReferralNotificationRoute?: boolean;
  verifiedServerQuote?: ReferralPassengerFareQuoteRecord;
  referralPassengerLifecyclePatch?: NonNullable<
    OwnedOrderRecord["referralPassengerLifecycle"]
  >;
};

const MAX_COMPLETION_PROOF_PHOTO_COUNT = 5;
const MAX_COMPLETION_PROOF_PHOTO_BYTES = 600 * 1024;
const BASE64_DATA_URL_PREFIX = /^data:[^;]+;base64,/i;
const BASE64_PAYLOAD_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DEFAULT_TENANT_SERVICE_PROGRAM_ID = "tenant-program-enterprise-dispatch";
const DEFAULT_CERTIFICATE_SERVICE_PHONE = "02-2944-0985";
const DEFAULT_AUTHORITY_COMPLAINT_PHONE = "1999";
const DRIVER_COMPLETION_OUTBOX_MAX_ATTEMPTS = 5;
const DRIVER_COMPLETION_OUTBOX_LEASE_MS = 60_000;
const DRIVER_COMPLETION_OUTBOX_RETRY_MS = 5_000;
const DRIVER_COMPLETION_OUTBOX_RECOVERY_POLL_MS = 15_000;
const DRIVER_COMPLETION_OUTBOX_RECOVERY_BATCH_SIZE = 25;

// SR-DISPATCH-SCHEDULER-001: background wall-clock sweep for dispatch-timeout
// and reservation-hold escalation, mirroring the driver-completion-outbox
// polling pattern above -- a plain setInterval that re-derives its work from
// current persisted/in-memory state on every tick, so it is safe to restart
// and safe to run from more than one instance (the underlying mutations
// `handleDispatchTimeout` / `dispatchOrder` already fence themselves against
// a stale or repeated call).
const DISPATCH_SCHEDULER_SWEEP_INTERVAL_MS = 15_000;
const DISPATCH_MATCHING_TIMEOUT_DEFAULT_MS = 90_000;

// Hard eligibility reasons that must NEVER be re-admitted by the scarcity
// fallback below. Dispatching a vehicle that failed the airport-permit gate to an
// airport-transfer order is a compliance violation, not a graceful degradation:
// a broad business_dispatch candidate must not satisfy an airport-transfer order
// just because no airport-eligible supply is currently available. Other hard
// reasons keep the existing anti-stranding fallback behaviour.
const NON_BYPASSABLE_HARD_REASON_CODES: ReadonlySet<string> = new Set([
  "MISSING_AIRPORT_ELIGIBILITY",
  "INCIDENT_MATCHING_SUPPRESSION",
]);

export const PENDING_DISPATCH_JOB_STATUSES: ReadonlySet<
  DispatchJobRecord["status"]
> = new Set(["matching", "reserved", "queued", "redispatch_required"]);

// The assigned board still displays live ETAs for trips in progress. Keep
// those jobs out of the pending queue count.
function hasLiveDispatchEta(job: DispatchJobRecord) {
  return (
    job.status === "assigned" || PENDING_DISPATCH_JOB_STATUSES.has(job.status)
  );
}

/** In-memory twin of the repository's open-or-recent SQL predicate. */
function isOrderOpenOrRecent(
  order: Pick<OwnedOrderRecord, "status" | "createdAt">,
  window: OpenOrRecentWindow | "open",
) {
  if (order.status !== "completed" && order.status !== "cancelled") return true;
  if (window === "open") return false;
  const createdAt = Date.parse(order.createdAt);
  return !Number.isNaN(createdAt) && createdAt >= window.createdSince.getTime();
}

@Injectable()
export class OwnedMobilityService
  implements
    OnModuleInit,
    OnApplicationBootstrap,
    OnModuleDestroy,
    OnApplicationShutdown
{
  private readonly logger = new Logger(OwnedMobilityService.name);
  private readonly pendingWorkflowWrites = new Set<Promise<void>>();

  private orders: OwnedOrderRecord[] = [];
  @Optional()
  @Inject(PartnerNotificationNavigationRepository)
  private partnerNotificationNavigationRepository?: PartnerNotificationNavigationRepository;

  private dispatchJobs: DispatchJobRecord[] = [];

  private dispatchAttempts: DispatchAttemptRecord[] = [];

  private dispatchAssignments: DispatchAssignmentRecord[] = [];

  private driverTasks: DriverTaskRecord[] = [];

  private dispatchTraceLogs: DispatchTraceLogRecord[] = [];

  private passengerDisclosureSnapshots: PassengerDispatchDisclosureSnapshot[] =
    [];

  private consumerNotificationOutbox: ConsumerNotificationOutboxRecord[] = [];

  private queueEntries: QueueEntryRecord[] = [];
  private readonly queueCommands = new Map<string, Promise<unknown>>();
  private readonly waypointCommands = new Map<string, Promise<unknown>>();

  // Per-observation route reads are shared by the existing 3-second SSE readers.
  // Bound both cached promises and outstanding provider work, including timeouts.
  private readonly passengerDropoffRoutes = new Map<
    string,
    {
      expiresAt: number;
      result: Promise<PassengerRideDropoffRouteEstimate | null>;
    }
  >();
  private passengerDropoffProviderCalls = 0;

  private profileQueuePolicies: Map<
    RuntimeProfileCode,
    Set<DispatchQueueMode>
  > = new Map([
    ["multi_taxi_direct", new Set(["virtual_matching"])],
    [
      "ordinary_taxi",
      new Set(["virtual_matching", "physical_rank", "taxi_stand"]),
    ],
    [
      "business_dispatch",
      new Set(["virtual_matching", "physical_rank", "taxi_stand"]),
    ],
  ]);

  /** Maps forwarded mirror order IDs to their source platform codes. */
  private forwarderSourceMap = new Map<string, string>();

  private driverCompletionRecoveryTimer: ReturnType<typeof setInterval> | null =
    null;

  private driverCompletionOutboxDrainPromise: Promise<void> | null = null;
  private driverCompletionOutboxDrainRequested = false;
  private driverCompletionOutboxStopping = false;

  private dispatchSchedulerSweepTimer: ReturnType<typeof setInterval> | null =
    null;
  private dispatchSchedulerSweepRunning = false;

  private minLeadTimeMinutes = 15;

  getMinLeadTimeMinutes(): number {
    const envVal =
      process.env.SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES ??
      process.env.MULTI_TAXI_MIN_LEAD_TIME_MINUTES;
    if (envVal !== undefined && envVal !== "") {
      const parsed = Number(envVal);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
    return this.minLeadTimeMinutes;
  }

  setMinLeadTimeMinutes(minutes: number) {
    this.minLeadTimeMinutes = Math.max(0, minutes);
  }

  getReservationWindowMinutes(): number {
    return 30;
  }

  constructor(
    private readonly regulatoryRegistryService: RegulatoryRegistryService,
    private readonly auditNotificationService: AuditNotificationService,
    private readonly callcenterService: CallcenterService,
    private readonly ownedMobilityTaskEventsService: OwnedMobilityTaskEventsService,
    @Optional()
    private readonly opsDispatchEventsService?: OpsDispatchEventsService,
    @Optional()
    private readonly ownedMobilityRepository?: OwnedMobilityRepository,
    @Optional()
    private readonly tenantPartnerService?: TenantPartnerService,

    // NOTE(integration 20260605): the two SVC params below are appended LAST
    // (both @Optional) so the original 7-param positional order is preserved for
    // unit-test harnesses. e2e-svc-013 had inserted vehicleEligibilityService at
    // position 2, which silently shifted every positional arg in ~16 harnesses.
    @Optional()
    private readonly vehicleEligibilityService?: VehicleEligibilityService,
    @Optional()
    private readonly serviceProductService?: ServiceProductService,
    @Optional()
    private readonly eventEmitter?: EventEmitter2,
    @Optional()
    private readonly runtimeEligibilityEvaluator?: RuntimeEligibilityEvaluator,
    @Optional()
    private readonly sandboxFallbackCostPolicyResolver: SandboxFallbackCostPolicyResolverService = new SandboxFallbackCostPolicyResolverService(),
    @Optional()
    @Inject(forwardRef(() => SandboxDispatchGateService))
    private readonly sandboxDispatchGateService?: SandboxDispatchGateService,
    private readonly serviceAreaService?: ServiceAreaService,
    @Optional()
    private readonly fareAnomalyService?: FareAnomalyService,
    @Optional()
    private readonly idempotencyService?: IdempotencyService,
    // Appended LAST (@Optional) for the same reason as the SVC params above:
    // preserves every existing positional-arg unit-test harness.
    @Optional()
    private readonly voiceBookingRepository?: VoiceBookingRepository,
    @Optional()
    @Inject(forwardRef(() => OwnedAutonomousDispatchExecutorService))
    private readonly autonomousDispatchExecutor?: OwnedAutonomousDispatchExecutorService,
    // Appended LAST (@Optional) for the same reason as the other trailing
    // params above: preserves every existing positional-arg unit-test
    // harness that constructs this service directly.
    @Optional()
    private readonly platformPresenceService?: PlatformPresenceService,
    @Optional()
    private readonly partnerUserIdentityLinkRepository?: PartnerUserIdentityLinkRepository,
    @Optional()
    private readonly receiptFleetRepository?: FleetPartnerRepository,
    @Optional()
    private readonly receiptRegistryRepository?: RegulatoryRegistryRepository,
    @Optional()
    private readonly receiptPaymentMethods?: PaymentMethodService,
    @Optional()
    @InjectMaskedCallPort()
    private readonly tenantMaskedCallPort?: MaskedCallPort,
    // Appended LAST: preserve all existing positional constructor consumers.
    @Optional()
    private readonly passengerRouteGeoService?: GeoService,
    @Optional()
    private readonly referralFareRepository?: PassengerFareRepository,
    @Optional() private readonly referralComplaintService?: ComplaintService,
    @Optional() private readonly multiTaxiRepository?: MultiTaxiRepository,
    // Required in Nest. Preserve positional construction by existing callers.
    @Inject(DriverSettingsService)
    private readonly driverSettingsService?: DriverSettingsService,
    @Inject(forwardRef(() => ShiftAttendanceService))
    private readonly shifts?: ShiftAttendanceService,
    @Inject(forwardRef(() => ForwarderService))
    private readonly forwarder?: ForwarderService,
    // Appended LAST: preserve all existing positional constructor consumers.
    @Optional()
    private readonly driverProofPushDispatcher?: DriverProofPushDispatcher,
    @Optional()
    private readonly driverTaskOfferPushDispatcher?: DriverTaskOfferPushDispatcher,
  ) {
    this.forwarder?.registerOwnedTripReader(this);
  }

  hasOccupiedOwnedTask(driverId: string) {
    return this.driverTasks.some(
      (task) =>
        task.driverId === driverId &&
        occupiedTaskStatuses.includes(task.status) &&
        !this.isForwardedMirrorTask(task),
    );
  }

  private _fallbackIdempotencyService?: IdempotencyService;
  private _fallbackAutonomousDispatchExecutor?: OwnedAutonomousDispatchExecutorService;

  getIdempotencyService(): IdempotencyService {
    if (this.idempotencyService) {
      return this.idempotencyService;
    }
    if (!this._fallbackIdempotencyService) {
      this._fallbackIdempotencyService = new IdempotencyService(
        new IdempotencyRepository(),
      );
    }
    return this._fallbackIdempotencyService;
  }

  getAutonomousDispatchExecutor(): OwnedAutonomousDispatchExecutorService {
    if (this.autonomousDispatchExecutor) {
      return this.autonomousDispatchExecutor;
    }
    if (!this._fallbackAutonomousDispatchExecutor) {
      this._fallbackAutonomousDispatchExecutor =
        new OwnedAutonomousDispatchExecutorService(
          this,
          this.ownedMobilityRepository,
          this.ownedMobilityTaskEventsService,
          this.opsDispatchEventsService,
          this.getIdempotencyService(),
        );
    }
    return this._fallbackAutonomousDispatchExecutor;
  }

  getDispatchJob(dispatchJobId: string): DispatchJobRecord | null {
    return (
      this.dispatchJobs.find(
        (candidateJob) => candidateJob.dispatchJobId === dispatchJobId,
      ) ?? null
    );
  }

  getActiveDispatchJobForOrder(orderId: string): DispatchJobRecord | null {
    return (
      this.dispatchJobs.find(
        (candidateJob) =>
          candidateJob.orderId === orderId &&
          ["matching", "assigned", "reserved"].includes(candidateJob.status),
      ) ?? null
    );
  }

  getLatestDispatchJobForOrder(orderId: string): DispatchJobRecord | null {
    return (
      this.dispatchJobs.find(
        (candidateJob) => candidateJob.orderId === orderId,
      ) ?? null
    );
  }

  getActiveDispatchAssignmentForOrder(
    orderId: string,
  ): DispatchAssignmentRecord | null {
    return (
      this.dispatchAssignments.find(
        (assignment) =>
          assignment.orderId === orderId &&
          ["assigned", "accepted"].includes(assignment.status),
      ) ?? null
    );
  }

  getActiveDriverTaskForAssignment(
    assignmentId: string,
  ): DriverTaskRecord | null {
    return (
      this.driverTasks.find(
        (task) =>
          task.assignmentId === assignmentId &&
          !["completed", "cancelled", "rejected"].includes(task.status),
      ) ?? null
    );
  }

  getDispatchAssignmentsForOrder(orderId: string): DispatchAssignmentRecord[] {
    return this.dispatchAssignments.filter(
      (assignment) => assignment.orderId === orderId,
    );
  }

  getDriverTasksForOrder(orderId: string): DriverTaskRecord[] {
    return this.driverTasks.filter((task) => task.orderId === orderId);
  }

  async listEligibleDispatchCandidatesForOrder(
    orderId: string,
  ): Promise<DispatchCandidate[]> {
    const order = this.requireOrder(orderId);
    await this.prepareDispatchEligibility(order);
    return this.excludePlatformPresenceBlockedCandidates(
      await this.automaticDispatchCandidates(order),
    );
  }

  executeAutoDispatch(
    orderId: string,
    options?: { requestId?: string; idempotencyKey?: string },
  ) {
    return this.getAutonomousDispatchExecutor().requestDispatch(
      orderId,
      options,
    );
  }

  async hasOwnedAutoAcceptConsent(driverId: string) {
    const settings = (
      await this.driverSettingsService?.readForDispatch([driverId])
    )?.get(driverId);
    return (
      settings?.autoAcceptAllowed?.owned === true &&
      settings.autoAcceptByPlatform?.owned === true
    );
  }

  private callRecordingListenersRegistered = false;

  // Register call-recording listeners here (not in the constructor): with the
  // forwardRef circular dependency on SandboxDispatchGateService, registering
  // cross-service callbacks during construction can bind them to a partially
  // resolved CallcenterService reference whose events never reach the
  // fully-resolved singleton. onModuleInit runs once on the resolved instance.
  // Idempotent so unit tests (which construct directly and may invoke it more
  // than once) do not double-register.
  registerCallRecordingListeners() {
    if (this.callRecordingListenersRegistered) {
      return;
    }
    this.callRecordingListenersRegistered = true;
    this.callcenterService.registerRecordingAttachmentListener((event) =>
      this.handleCallRecordingAttached(event),
    );
    this.callcenterService.registerRecordingStateChangeListener((event) =>
      this.handleCallRecordingStateChanged(event),
    );
  }

  async onModuleInit() {
    this.registerCallRecordingListeners();

    if (!this.ownedMobilityRepository) {
      return;
    }

    try {
      const persistedState = await this.ownedMobilityRepository.loadState();
      this.orders = persistedState.orders.map((order) =>
        this.cloneOrder(order),
      );
      this.dispatchJobs = persistedState.dispatchJobs.map((job) => ({
        ...job,
      }));
      this.dispatchAttempts = persistedState.dispatchAttempts.map(
        (attempt) => ({
          ...attempt,
        }),
      );
      this.dispatchAssignments = persistedState.dispatchAssignments.map(
        (assignment) => ({ ...assignment }),
      );
      this.driverTasks = persistedState.driverTasks.map((task) =>
        this.cloneTask(task),
      );
      this.dispatchTraceLogs = persistedState.dispatchTraceLogs.map(
        (traceLog) => this.cloneTraceLog(traceLog),
      );
      this.passengerDisclosureSnapshots =
        persistedState.passengerDisclosureSnapshots.map((snapshot) =>
          this.clonePassengerDisclosureSnapshot(snapshot),
        );
      this.consumerNotificationOutbox =
        persistedState.consumerNotificationOutbox.map((outbox) => ({
          ...outbox,
          payload: { ...outbox.payload },
        }));
      this.queueEntries = this.rebuildQueueEntriesFromTraceLogs(
        this.dispatchTraceLogs,
      );
    } catch (error) {
      this.ownedMobilityRepository.reportPersistenceFailure(
        error,
        "module init",
      );
    }
  }

  async onApplicationBootstrap() {
    this.driverCompletionOutboxStopping = false;
    this.startDispatchSchedulerPolling();
    void this.runDispatchSchedulerSweep().catch((error) => {
      this.logger.error(
        `Initial dispatch scheduler sweep failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    if (!this.ownedMobilityRepository?.isEnabled()) {
      return;
    }
    this.startDriverCompletionOutboxRecoveryPolling();
    this.triggerDriverCompletionOutboxDispatch();
  }

  async onModuleDestroy() {
    await this.shutdownDrain();
  }

  async onApplicationShutdown() {
    await this.shutdownDrain();
  }

  private async shutdownDrain() {
    this.driverCompletionOutboxStopping = true;
    this.driverCompletionOutboxDrainRequested = false;
    if (this.driverCompletionRecoveryTimer) {
      clearInterval(this.driverCompletionRecoveryTimer);
      this.driverCompletionRecoveryTimer = null;
    }
    if (this.dispatchSchedulerSweepTimer) {
      clearInterval(this.dispatchSchedulerSweepTimer);
      this.dispatchSchedulerSweepTimer = null;
    }
    const activeDrain = this.driverCompletionOutboxDrainPromise;
    if (activeDrain) {
      await activeDrain;
    }
  }

  createPassengerOrder(
    command: CreateOwnedOrderCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
  ): OwnedOrderRecord;
  createPassengerOrder(
    command: CreateOwnedOrderCommand,
    identity: BootstrapRequestIdentity | null | undefined,
    requestId: string | undefined,
    runtimeProfileCodeHeader: string | undefined,
    idempotencyKeyHeader: string | undefined,
    options?: { required?: boolean },
  ): Promise<OwnedOrderRecord>;
  createPassengerOrder(
    command: CreateOwnedOrderCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    idempotencyKeyHeader?: string,
    options?: { required?: boolean },
  ): MaybePromise<OwnedOrderRecord>;
  createPassengerOrder(
    command: CreateOwnedOrderCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    idempotencyKeyHeader?: string,
    options?: { required?: boolean },
  ): MaybePromise<OwnedOrderRecord> {
    const resolvedKey =
      idempotencyKeyHeader?.trim() ||
      command.idempotencyKey?.trim() ||
      undefined;

    if (resolvedKey || options?.required) {
      return this._executePassengerOrderIdempotent(
        command,
        resolvedKey,
        identity,
        requestId,
        runtimeProfileCodeHeader,
        options,
      );
    }

    return this._executeCreatePassengerOrder(
      command,
      identity,
      requestId,
      runtimeProfileCodeHeader,
    );
  }

  private async _executePassengerOrderIdempotent(
    command: CreateOwnedOrderCommand,
    resolvedKey?: string,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    options?: { required?: boolean },
  ): Promise<OwnedOrderRecord> {
    const scope = "orders:passenger_create";
    const repository = this.ownedMobilityRepository;
    // Only a database-backed repository can commit both records together.
    // Other stores keep using the injected idempotency service.
    const afterCommit: Array<() => void> | undefined =
      resolvedKey && repository?.isDatabaseEnabled?.() ? [] : undefined;
    const request: ExecuteIdempotentOptions<OwnedOrderRecord> = {
      scope,
      idempotencyKey: resolvedKey,
      tenantId: null,
      actorId: identity?.actorId ?? command.passenger?.passengerId ?? null,
      requestPath: "/owned-mobility/orders",
      required: options?.required ?? false,
      payload: {
        ...command,
        ...(command.idempotencyKey ? { idempotencyKey: resolvedKey } : {}),
      },
      execute: async () => {
        const order = await this._executeCreatePassengerOrder(
          command,
          identity,
          requestId,
          runtimeProfileCodeHeader,
          afterCommit,
        );
        return {
          data: order,
          statusCode: 201,
        };
      },
    };

    const result =
      afterCommit && repository
        ? await repository.createPassengerOrderWithReceipt(request)
        : await this.getIdempotencyService().execute(request);
    for (const effect of afterCommit ?? []) effect();
    return result.data;
  }

  private _executeCreatePassengerOrder(
    command: CreateOwnedOrderCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    afterCommit?: Array<() => void>,
  ): MaybePromise<OwnedOrderRecord> {
    this.assertRuntimeProfileAllowances(command, runtimeProfileCodeHeader);
    this.assertAddress(command.pickup?.address, "pickup.address");
    this.assertAddress(command.dropoff?.address, "dropoff.address");

    const now = new Date().toISOString();
    const etaSnapshot: EtaSnapshot = {
      etaMinutes: 8,
      calculatedAt: now,
    };
    // CRC-BE-003: attribute referral-channel passenger rides. The handoff
    // session (CRC-BE-002) carries partnerEntrySlug on the identity; stamp it
    // onto the order so owned-mobility → billing-settlement referral settlement
    // (CRC-BE-005) can attribute + revenue-share the ride. Non-referral rides
    // (no partnerEntrySlug on the identity) stay null.
    const partnerEntrySlug = identity?.partnerEntrySlug?.trim() || null;
    const order: OwnedOrderRecord = {
      orderId: randomUUID(),
      orderNo: this.nextOrderNo(),
      orderSource: "app",
      orderDomain: "owned",
      tenantId: null,
      partnerId: identity?.partnerId ?? null,
      partnerProgramId: identity?.partnerProgramId ?? null,
      partnerEntrySlug,
      eligibilityVerificationId: null,
      issuerAuthorizationRef: null,
      passengerDisclosure: null,
      serviceBucket: "standard_taxi",
      dispatchSemantics: "realtime",
      businessDispatchSubtype: null,
      status: "ready_for_dispatch",
      pickup: {
        ...command.pickup,
      },
      dropoff: {
        ...command.dropoff,
      },
      passenger: {
        ...command.passenger,
      },
      bookingId: null,
      bookingType: null,
      etaSnapshot,
      callId: null,
      recordingId: null,
      reservationWindowStart: null,
      reservationWindowEnd: null,
      recurrenceRule: null,
      modifiableUntil: null,
      cancelableUntil: null,
      bookedBy: null,
      onsiteContact: null,
      costCenter: null,
      vehiclePreference: null,
      benefitReference: null,
      direction: null,
      flightNo: null,
      terminal: null,
      luggageCount: null,
      notes: null,
      fixedPrice: false,
      quotedFare: null,
      quotedFareSource: null,
      quotedFareRuleVersion: null,
      manualFareOverride: null,
      exceptionHold: null,
      proofRequirements: {
        minPhotoCount: 0,
        signoffRequired: false,
        expenseProofRequired: false,
      },
      approvalState: "not_required",
      approvalRequestIds: [],
      complianceFlags: [],
      cancelledAt: null,
      cancelReason: null,
      reservationHoldStatus: "none",
      reservationHoldId: null,
      reservationHoldExpiresAt: null,
      dispatchAttemptCount: 0,
      lastDispatchFailureReason: null,
      noSupplyEscalation: null,
      dispatchTimeout: null,
      createdAt: now,
      updatedAt: now,
    };

    this.applyServiceAreaCreationPolicy(
      order,
      {
        actorId: null,
        actorType: "referral_passenger",
        surface: "passenger_entry",
      },
      requestId,
      afterCommit ? { reason: "booking_creation", afterCommit } : undefined,
    );
    const traceLog = this.buildTraceLog(
      order.orderId,
      "order.ready_for_dispatch",
      {
        serviceBucket: order.serviceBucket,
        dispatchSemantics: order.dispatchSemantics,
      },
    );
    const publishCreation = () => {
      this.orders = [this.stampServiceProductCode(order), ...this.orders];
      this.dispatchTraceLogs = [traceLog, ...this.dispatchTraceLogs];
      this.recordAudit(
        {
          actorId: null,
          actorType: "system",
          tenantId: null,
          moduleName: "order",
          actionName: "create_owned_standard_taxi_order",
          resourceType: "order",
          resourceId: order.orderId,
          newValuesSummary: {
            orderSource: order.orderSource,
            status: order.status,
          },
        },
        requestId,
      );
      this.opsDispatchEventsService?.publishOrderCreated(
        this.cloneOrder(order),
        requestId,
      );
    };
    const completeCreation = () => {
      if (afterCommit) afterCommit.push(publishCreation);
      else publishCreation();
      return this.cloneOrder(order);
    };
    if (this.ownedMobilityRepository) {
      return this.persistChangesRequired(
        {
          orders: [order],
          dispatchTraceLogs: [traceLog],
        },
        "create_passenger_order",
        { atomic: true },
      ).then(completeCreation);
    }
    return completeCreation();
  }

  validateMultiTaxiRideRequest(command: CreateMultiTaxiRideCommand) {
    this.assertNoCanonicalMultiTaxiContextOverrides(command);
    this.assertAddress(command.pickup?.address, "pickup.address");
    this.assertAddress(command.dropoff?.address, "dropoff.address");
    const requestedPickupAt = this.requireIsoTimestamp(
      command.requestedPickupAt,
      "requestedPickupAt",
    );
    if (!["on_demand", "scheduled"].includes(command.timingMode)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "MULTI_TAXI_TIMING_MODE_INVALID",
        "timingMode must be on_demand or scheduled.",
      );
    }
    if (command.timingMode === "scheduled") {
      const minLeadTimeMinutes = this.getMinLeadTimeMinutes();
      const minAllowedPickupMs = Date.now() + minLeadTimeMinutes * 60 * 1000;
      const requestedPickupMs = Date.parse(requestedPickupAt);
      if (requestedPickupMs < minAllowedPickupMs) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "TOO_SOON_TO_BOOK",
          `A scheduled multi-taxi ride requires at least ${minLeadTimeMinutes} minutes advance notice.`,
          {
            requestedPickupAt,
            minLeadTimeMinutes,
            minimumAllowedPickupAt: new Date(minAllowedPickupMs).toISOString(),
          },
        );
      }
    }
    return requestedPickupAt;
  }

  createMultiTaxiRide(
    command: CreateMultiTaxiRideCommand,
    authorization: MultiTaxiOperatingAuthorizationRecord,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    callContext?: MultiTaxiCallContext,
    commitCreation?: MultiTaxiCreationCommit,
    serviceSelection?: PassengerServiceSelection,
  ): MaybePromise<OwnedOrderRecord> {
    const requestedPickupAt = this.validateMultiTaxiRideRequest(command);
    if (callContext && !callContext.callId?.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "CALL_ID_REQUIRED",
        "Call-center multi-taxi rides require callId.",
      );
    }

    // SD §7.4: "`/call-center/multi-taxi/rides`...同樣依 callId 套用 §7.4
    // fence,不能換入口繞過" -- the callcenter/multi-taxi entry point must not
    // be usable to create a second order for a call a voice intent already
    // owns (or has a pending AI command for).
    const create = () => {
      if (callContext?.callId && this.voiceBookingRepository?.isEnabled()) {
        return this.assertNoConflictingVoiceIntentForCall(
          callContext.callId,
          "create_multi_taxi_ride",
        ).then(() =>
          this.buildAndPersistMultiTaxiRide(
            command,
            authorization,
            requestedPickupAt,
            identity,
            requestId,
            callContext,
            commitCreation,
            serviceSelection,
          ),
        );
      }

      return this.buildAndPersistMultiTaxiRide(
        command,
        authorization,
        requestedPickupAt,
        identity,
        requestId,
        callContext,
        commitCreation,
        serviceSelection,
      );
    };
    const preparing =
      this.serviceProductService?.prepareRuntimeProfileServiceProduct(
        "multi_taxi_direct",
        "taxi_reservation",
      );
    return preparing ? preparing.then(create) : create();
  }

  private buildAndPersistMultiTaxiRide(
    command: CreateMultiTaxiRideCommand,
    authorization: MultiTaxiOperatingAuthorizationRecord,
    requestedPickupAt: string,
    identity: BootstrapRequestIdentity | null | undefined,
    requestId: string | undefined,
    callContext: MultiTaxiCallContext | undefined,
    commitCreation?: MultiTaxiCreationCommit,
    serviceSelection?: PassengerServiceSelection,
  ): MaybePromise<OwnedOrderRecord> {
    const serviceProduct =
      this.serviceProductService?.getRuntimeServiceProductByType(
        "taxi_reservation",
      ) ?? null;
    if (serviceProduct && !serviceProduct.active) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "SERVICE_PRODUCT_INACTIVE",
        "The taxi_reservation service product is not active.",
      );
    }

    const now = new Date().toISOString();
    this.regulatoryRegistryService.registerOperatingAuthorizationOperator?.(
      authorization.authorizationId,
      authorization.operatorId,
    );
    const scheduled = command.timingMode === "scheduled";
    const reservationWindowEnd = scheduled
      ? new Date(
          Date.parse(requestedPickupAt) +
            this.getReservationWindowMinutes() * 60 * 1000,
        ).toISOString()
      : null;
    const order: OwnedOrderRecord = {
      ...(serviceSelection
        ? { serviceSelection: { ...serviceSelection } }
        : {}),
      orderId: randomUUID(),
      orderNo: this.nextOrderNo(),
      orderSource: callContext ? "phone" : "app",
      orderDomain: "owned",
      tenantId: null,
      partnerId: identity?.partnerId ?? null,
      partnerProgramId: identity?.partnerProgramId ?? null,
      partnerEntrySlug: identity?.partnerEntrySlug?.trim() || null,
      eligibilityVerificationId: null,
      issuerAuthorizationRef: null,
      passengerDisclosure: null,
      serviceBucket: "standard_taxi",
      dispatchSemantics: scheduled ? "reservation" : "realtime",
      businessDispatchSubtype: null,
      serviceProductCode: "taxi_reservation",
      runtimeProfileCode: "multi_taxi_direct",
      acquisitionMode: "platform_reserved",
      timingMode: command.timingMode,
      operatingAuthorizationId: authorization.authorizationId,
      queueMode: "virtual_matching",
      paymentMethodTokenRef: command.paymentMethodTokenRef?.trim() || null,
      status: "ready_for_dispatch",
      pickup: { ...command.pickup },
      dropoff: { ...command.dropoff },
      passenger: { ...command.passenger },
      bookingId: scheduled ? `booking-${randomUUID()}` : null,
      bookingType: scheduled ? "oneway" : null,
      etaSnapshot: {
        etaMinutes: scheduled ? 30 : 8,
        calculatedAt: now,
      },
      callId: callContext?.callId.trim() ?? null,
      recordingId: callContext?.recordingId?.trim() || null,
      reservationWindowStart: scheduled ? requestedPickupAt : null,
      reservationWindowEnd,
      recurrenceRule: null,
      modifiableUntil: scheduled
        ? new Date(Date.parse(requestedPickupAt) - 30 * 60 * 1000).toISOString()
        : null,
      cancelableUntil: scheduled
        ? new Date(Date.parse(requestedPickupAt) - 30 * 60 * 1000).toISOString()
        : null,
      bookedBy: null,
      onsiteContact: null,
      costCenter: null,
      vehiclePreference: null,
      benefitReference: null,
      direction: null,
      flightNo: null,
      terminal: null,
      luggageCount: null,
      notes: callContext?.notes?.trim() || null,
      fixedPrice: false,
      quotedFare: null,
      quotedFareSource: null,
      quotedFareRuleVersion: authorization.activeFareVersionId.trim() || null,
      manualFareOverride: null,
      exceptionHold: null,
      proofRequirements: {
        minPhotoCount: 0,
        signoffRequired: false,
        expenseProofRequired: false,
      },
      approvalState: "not_required",
      approvalRequestIds: [],
      complianceFlags: [
        "multi_taxi_operating_authorization_verified",
        "platform_reserved",
      ],
      cancelledAt: null,
      cancelReason: null,
      reservationHoldStatus: scheduled ? "requested" : "none",
      reservationHoldId: scheduled ? randomUUID() : null,
      reservationHoldExpiresAt: scheduled ? reservationWindowEnd : null,
      dispatchAttemptCount: 0,
      lastDispatchFailureReason: null,
      noSupplyEscalation: null,
      dispatchTimeout: null,
      createdAt: now,
      updatedAt: now,
    };

    this.applyServiceAreaCreationPolicy(
      order,
      {
        actorId: identity?.actorId ?? null,
        actorType: callContext ? "ops_user" : "referral_passenger",
        surface: callContext ? "callcenter" : "passenger_entry",
      },
      requestId,
    );
    const traceLog = this.buildTraceLog(
      order.orderId,
      "multi_taxi.order.ready_for_dispatch",
      {
        runtimeProfileCode: order.runtimeProfileCode,
        serviceProductCode: order.serviceProductCode,
        acquisitionMode: order.acquisitionMode,
        timingMode: order.timingMode,
        operatingAuthorizationId: order.operatingAuthorizationId,
      },
    );

    const completeCreation = () => {
      this.orders = [order, ...this.orders];
      this.dispatchTraceLogs = [traceLog, ...this.dispatchTraceLogs];
      this.recordAudit(
        {
          actorId: identity?.actorId ?? null,
          actorType: callContext ? "ops_user" : "system",
          tenantId: null,
          moduleName: "order",
          actionName: "create_multi_taxi_direct_order",
          resourceType: "order",
          resourceId: order.orderId,
          newValuesSummary: {
            runtimeProfileCode: order.runtimeProfileCode,
            timingMode: order.timingMode,
            operatingAuthorizationId: order.operatingAuthorizationId,
          },
        },
        requestId,
      );
      this.opsDispatchEventsService?.publishOrderCreated(
        this.cloneOrder(order),
        requestId,
      );
      return this.cloneOrder(order);
    };

    if (commitCreation) {
      const repository = this.ownedMobilityRepository;
      if (!repository?.isEnabled()) {
        throw new ApiRequestError(
          503,
          "PASSENGER_BOOKING_STORAGE_UNAVAILABLE",
          "Account bookings require durable storage.",
        );
      }
      return commitCreation(this.cloneOrder(order), (executor) =>
        repository.persistOrderWorkflow(executor, {
          orders: [order],
          dispatchTraceLogs: [traceLog],
        }),
      ).then(completeCreation);
    }
    if (this.ownedMobilityRepository) {
      return this.persistChangesRequired(
        { orders: [order], dispatchTraceLogs: [traceLog] },
        "create_multi_taxi_ride",
      ).then(completeCreation);
    } else {
      this.persistChanges(
        { orders: [order], dispatchTraceLogs: [traceLog] },
        "create_multi_taxi_ride",
      );
      return completeCreation();
    }
  }

  /**
   * SD §7.4: the "另一電話建單入口" -- must apply the same fence as the voice
   * commit path before creating a brand-new phone order for `command.callId`.
   * Returns synchronously (legacy behavior, relied on by many unit-test
   * harnesses that construct this service without a DB) when
   * `voiceBookingRepository` is absent/disabled; only becomes a `Promise`
   * when durable voice state actually needs to be consulted.
   */
  createCallCenterOrder(
    command: CreateCallCenterOrderCommand,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    identity?: BootstrapRequestIdentity | null,
  ): MaybePromise<OwnedOrderRecord> {
    for (const field of [
      "bookingQualification",
      "serviceProductCode",
      "operatingAuthorizationId",
      "acquisitionMode",
      "timingMode",
      "queueMode",
      "requestedAt",
      "reservationWindowStart",
      "reservationWindowEnd",
    ]) {
      if (field in command)
        throw new ApiRequestError(
          409,
          "CALL_CENTER_PRODUCT_ROUTE_REQUIRED",
          "Product and scheduled requests require their dedicated booking route.",
          { field },
        );
    }
    this.assertRuntimeProfileAllowances(command, runtimeProfileCodeHeader);
    this.assertAddress(command.pickup?.address, "pickup.address");
    this.assertAddress(command.dropoff?.address, "dropoff.address");
    if (!command.callId?.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "CALL_ID_REQUIRED",
        "Call center orders require call_id.",
      );
    }

    if (this.voiceBookingRepository?.isEnabled()) {
      return this.assertNoConflictingVoiceIntentForCall(
        command.callId,
        "create_call_center_order",
      ).then(() =>
        this.buildAndPersistCallCenterOrder(command, requestId, identity),
      );
    }

    return this.buildAndPersistCallCenterOrder(command, requestId, identity);
  }

  /**
   * SD §7.4/§7.5: shared fence for every legacy entry point that can create
   * or rebind an order for a `callId` that a voice session may already own.
   * A `bound` outcome means a succeeded AI command already produced an
   * order for this call -- creating another one here would be the exact
   * "第二筆有效 intent order" the SD forbids. A `pending` outcome means an AI
   * command is still being reconciled and must not be raced by a manual
   * create. `none` (no voice session, no intent, or a rejected intent with
   * no order) falls through to existing legacy behavior unchanged.
   */
  private async assertNoConflictingVoiceIntentForCall(
    callId: string,
    context: string,
  ) {
    const outcome = await resolveVoiceOrderFence(
      this.voiceBookingRepository,
      callId,
    );
    if (outcome.kind === "bound") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "VOICE_ORDER_ALREADY_LINKED",
        `Call ${callId} is already linked to an AI-originated order; use the existing order instead of creating a new one.`,
        { callId, orderId: outcome.orderId, context },
      );
    }
    if (outcome.kind === "pending") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "VOICE_ACTION_PENDING",
        `An AI booking command for call ${callId} is still pending reconciliation; wait for it to resolve before creating a manual order.`,
        { callId, intentId: outcome.intentId, context },
      );
    }
  }

  private buildAndPersistCallCenterOrder(
    command: CreateCallCenterOrderCommand,
    requestId: string | undefined,
    identity: BootstrapRequestIdentity | null | undefined,
  ): MaybePromise<OwnedOrderRecord> {
    const bookingRequirements =
      command.bookingRequirements === undefined
        ? undefined
        : validateBookingRequirements(command.bookingRequirements);
    const recordingId = command.recordingId?.trim() || null;

    const now = new Date().toISOString();
    const order: OwnedOrderRecord = {
      ...(bookingRequirements ? { bookingRequirements } : {}),
      orderId: randomUUID(),
      orderNo: this.nextOrderNo(),
      orderSource: "phone",
      orderDomain: "owned",
      tenantId: null,
      partnerId: null,
      partnerProgramId: null,
      partnerEntrySlug: null,
      eligibilityVerificationId: null,
      issuerAuthorizationRef: null,
      passengerDisclosure: null,
      serviceBucket: "standard_taxi",
      dispatchSemantics: "realtime",
      businessDispatchSubtype: null,
      status: "ready_for_dispatch",
      pickup: {
        ...command.pickup,
      },
      dropoff: {
        ...command.dropoff,
      },
      passenger: {
        ...command.passenger,
      },
      bookingId: null,
      bookingType: null,
      etaSnapshot: {
        etaMinutes: 10,
        calculatedAt: now,
      },
      callId: command.callId,
      recordingId,
      reservationWindowStart: null,
      reservationWindowEnd: null,
      recurrenceRule: null,
      modifiableUntil: null,
      cancelableUntil: null,
      bookedBy: null,
      onsiteContact: null,
      costCenter: null,
      vehiclePreference: null,
      benefitReference: null,
      direction: null,
      flightNo: null,
      terminal: null,
      luggageCount: bookingRequirements?.luggageCount ?? null,
      notes: command.notes?.trim() || null,
      fixedPrice: false,
      quotedFare: null,
      quotedFareSource: null,
      quotedFareRuleVersion: null,
      manualFareOverride: null,
      exceptionHold: null,
      proofRequirements: {
        minPhotoCount: 0,
        signoffRequired: false,
        expenseProofRequired: false,
      },
      approvalState: "not_required",
      approvalRequestIds: [],
      complianceFlags: recordingId
        ? ["recording_bound"]
        : ["recording_pending"],
      cancelledAt: null,
      cancelReason: null,
      mapFallbackReview: command.mapFallbackReview?.reasonCode
        ? {
            reasonCode: command.mapFallbackReview.reasonCode,
            providerAvailable: command.mapFallbackReview.providerAvailable,
            providerDegraded: command.mapFallbackReview.providerDegraded,
            providerReasonCode:
              command.mapFallbackReview.providerReasonCode ?? null,
          }
        : null,
      reservationHoldStatus: "none",
      reservationHoldId: null,
      reservationHoldExpiresAt: null,
      dispatchAttemptCount: 0,
      lastDispatchFailureReason: null,
      noSupplyEscalation: null,
      dispatchTimeout: null,
      createdAt: now,
      updatedAt: now,
    };

    this.applyServiceAreaCreationPolicy(
      order,
      {
        actorId: command.agentId,
        actorType: "ops_user",
        surface: "callcenter",
      },
      requestId,
    );
    Object.assign(order, this.stampServiceProductCode(order));
    const completeCreation = () => {
      // A link listener can refine the staged recording state. Its commit
      // hook publishes that exact final row before this creation hook runs.
      const committed = this.orders.find(
        (current) => current.orderId === order.orderId,
      );
      if (committed) Object.assign(order, committed);
      this.orders = [
        this.cloneOrder(order),
        ...this.orders.filter((current) => current.orderId !== order.orderId),
      ];
      this.recordAudit(
        {
          // SD §7.5: "actor 從 authenticated identity 注入,不能採 body.agentId" --
          // command.agentId is retained only as descriptive call-session
          // metadata (who staffed the call, used for spatial-audit/trace
          // attribution above); the actor of record for this mutation is the
          // authenticated caller when one is available.
          actorId: identity?.actorId?.trim() || command.agentId,
          actorType: "ops_user",
          tenantId: null,
          moduleName: "callcenter",
          actionName: "create_phone_order",
          resourceType: "order",
          resourceId: order.orderId,
          newValuesSummary: {
            callId: command.callId,
            recordingId: order.recordingId,
            status: order.status,
          },
        },
        requestId,
      );
      void this.opsDispatchEventsService?.publishOrderCreated(
        this.cloneOrder(order),
        requestId,
      );
      return this.cloneOrder(order);
    };
    let traceLog: DispatchTraceLogRecord;
    const linked = this.callcenterService.withPhoneOrderSession(
      {
        callId: command.callId,
        callType: "booking",
        callerPhone: command.passenger?.phone,
        agentId: command.agentId,
        linkedOrderId: order.orderId,
        recordingId,
      },
      (session, write) => {
        order.complianceFlags = order.complianceFlags.filter(
          (flag) =>
            flag !== "recording_bound" &&
            flag !== "recording_pending" &&
            flag !== "recording_missing",
        );
        if (session.recordingId) {
          order.recordingId = session.recordingId;
          order.status = "ready_for_dispatch";
          this.addComplianceFlag(order, "recording_bound");
        } else {
          order.status = "recording_pending";
          this.addComplianceFlag(
            order,
            session.recordingState === "missing"
              ? "recording_missing"
              : "recording_pending",
          );
        }
        traceLog = this.buildPhoneTrace(
          order.orderId,
          "callcenter.order_created",
          {
            callId: command.callId,
            recordingId: order.recordingId,
            recordingPending: order.status === "recording_pending",
          },
        );
        const changes = { orders: [order], dispatchTraceLogs: [traceLog] };
        if (write && this.ownedMobilityRepository?.isEnabled()) {
          return this.ownedMobilityRepository.persistOrderWorkflow(
            write.executor,
            changes,
          );
        }
        if (this.ownedMobilityRepository)
          return this.persistChangesRequired(
            changes,
            "create_call_center_order",
          );
        return undefined;
      },
    );
    return this.afterMaybePromise(linked, () => {
      this.dispatchTraceLogs = [traceLog!, ...this.dispatchTraceLogs];
      return completeCreation();
    });
  }

  private buildPhoneTrace(
    orderId: string,
    eventType: string,
    details: Record<string, unknown>,
  ): DispatchTraceLogRecord {
    return {
      traceId: randomUUID(),
      orderId,
      eventType,
      message: eventType,
      details,
      createdAt: new Date().toISOString(),
    };
  }

  private publishPhoneRecordingUpdate(
    order: OwnedOrderRecord,
    traceLog: DispatchTraceLogRecord,
    audit?: () => void,
  ) {
    this.orders = [
      this.cloneOrder(order),
      ...this.orders.filter((current) => current.orderId !== order.orderId),
    ];
    this.dispatchTraceLogs = [traceLog, ...this.dispatchTraceLogs];
    audit?.();
  }

  private commitPhoneRecordingUpdate(
    order: OwnedOrderRecord,
    traceLog: DispatchTraceLogRecord,
    write?: PhoneSessionWrite,
    audit?: () => void,
  ): void | Promise<void> {
    const finish = () =>
      this.publishPhoneRecordingUpdate(order, traceLog, audit);
    const changes = { orders: [order], dispatchTraceLogs: [traceLog] };
    if (write && this.ownedMobilityRepository?.isEnabled()) {
      return this.ownedMobilityRepository
        .persistOrderWorkflow(write.executor, changes)
        .then(() => {
          write.afterCommit.push(finish);
        });
    }
    if (this.ownedMobilityRepository)
      return this.persistChangesRequired(
        changes,
        "phone_recording_update",
      ).then(finish);
    finish();
  }

  private async readPhoneRecordingOrder(
    write: PhoneSessionWrite,
    orderId: string,
  ) {
    const result = await write.executor.query<{ record: OwnedOrderRecord }>(
      "SELECT record FROM ops.phase1_owned_orders WHERE order_id = $1",
      [orderId],
    );
    const order = result.rows[0]?.record;
    if (!order)
      throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order was not found.");
    // Phone recording writers share the order row lock with dispatch writers.
    // Voice mutations retain their own authoritative transaction/lock order.
    if (!order.voiceIntentId && this.ownedMobilityRepository?.isEnabled()) {
      const locked = await this.ownedMobilityRepository.findOrderForUpdate(
        write.executor,
        orderId,
      );
      if (!locked)
        throw new ApiRequestError(
          404,
          "ORDER_NOT_FOUND",
          "Order was not found.",
        );
      return this.cloneOrder(locked.order);
    }
    return this.cloneOrder(order);
  }

  createTenantBooking(
    command: CreateTenantBookingCommand,
    tenantId: string,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    idempotencyKeyHeader?: string,
    options?: ReferralBookingOptions,
  ): MaybePromise<TenantBookingResult> {
    const resolvedKey =
      idempotencyKeyHeader?.trim() ||
      command.idempotencyKey?.trim() ||
      undefined;

    if (resolvedKey || options?.required) {
      return this._executeTenantBookingIdempotent(
        command,
        tenantId,
        resolvedKey,
        identity,
        requestId,
        runtimeProfileCodeHeader,
        options,
      );
    }

    if (
      this.hasTenantMasterReferences(command) &&
      this.tenantPartnerService?.isPersistenceEnabled()
    ) {
      return this.tenantPartnerService
        .readTenantMasterDirectory(tenantId)
        .then((directory) =>
          this._executeCreateTenantBooking(
            command,
            tenantId,
            identity,
            requestId,
            runtimeProfileCodeHeader,
            options,
            directory,
          ),
        );
    }
    return this._executeCreateTenantBooking(
      command,
      tenantId,
      identity,
      requestId,
      runtimeProfileCodeHeader,
      options,
    );
  }

  private hasTenantMasterReferences(command: {
    passengerId?: string | null;
    pickupAddressId?: string | null;
    dropoffAddressId?: string | null;
    costCenter?: string | null;
  }) {
    return Boolean(
      command.passengerId?.trim() ||
      command.pickupAddressId?.trim() ||
      command.dropoffAddressId?.trim() ||
      command.costCenter?.trim(),
    );
  }

  private async _executeTenantBookingIdempotent(
    command: CreateTenantBookingCommand,
    tenantId: string,
    resolvedKey?: string,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    options?: ReferralBookingOptions,
  ): Promise<TenantBookingResult> {
    const scope = `tenant:${tenantId}:booking_create`;
    const idempotencyService = this.getIdempotencyService();

    const result = await idempotencyService.execute<TenantBookingResult>({
      scope,
      idempotencyKey: resolvedKey,
      tenantId,
      actorId:
        identity?.actorId ??
        command.passengerId ??
        command.passenger?.passengerId ??
        null,
      requestPath: "/owned-mobility/tenant/bookings",
      required: options?.required ?? false,
      payload: {
        ...command,
        ...(command.idempotencyKey ? { idempotencyKey: resolvedKey } : {}),
      },
      execute: async () => {
        const directory =
          this.hasTenantMasterReferences(command) &&
          this.tenantPartnerService?.isPersistenceEnabled()
            ? await this.tenantPartnerService.readTenantMasterDirectory(
                tenantId,
              )
            : undefined;
        const bookingResult = await this._executeCreateTenantBooking(
          command,
          tenantId,
          identity,
          requestId,
          runtimeProfileCodeHeader,
          options,
          directory,
        );
        return {
          data: {
            ...bookingResult,
            replayed: false,
          },
          statusCode: 201,
        };
      },
    });

    return {
      ...result.data,
      replayed: result.isReplay,
    };
  }

  private _executeCreateTenantBooking(
    command: CreateTenantBookingCommand,
    tenantId: string,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    options?: ReferralBookingOptions,
    directory?: TenantMasterDirectoryContext,
  ): MaybePromise<TenantBookingResult> {
    this.assertRuntimeProfileAllowances(command, runtimeProfileCodeHeader);
    this.assertNonBlank(tenantId, "tenantId");
    this.assertTenantChannelCannotSetQuotedFare(command, identity);

    const routeStops =
      command.partnerBookingDetails?.subtype === "travel_agency_transfer"
        ? command.partnerBookingDetails.routeStops
        : undefined;
    if (
      routeStops !== undefined &&
      command.businessDispatchSubtype !== "travel_agency_transfer"
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TRAVEL_ROUTE_STOPS_INVALID",
        "routeStops are only available for travel bookings",
      );
    }
    if (
      routeStops !== undefined &&
      (!Array.isArray(routeStops) ||
        routeStops.some(
          (stop) =>
            !stop ||
            typeof stop.address !== "string" ||
            !stop.address.trim() ||
            typeof stop.lat !== "number" ||
            !Number.isFinite(stop.lat) ||
            Math.abs(stop.lat) > 90 ||
            typeof stop.lng !== "number" ||
            !Number.isFinite(stop.lng) ||
            Math.abs(stop.lng) > 180,
        ))
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TRAVEL_ROUTE_STOPS_INVALID",
        "routeStops must contain selected places with valid coordinates",
      );
    }

    this.assertBookingRules(
      command.businessDispatchSubtype,
      command.direction,
      command.flightNo,
    );
    const bookingServiceProduct = this.requireActiveBookingServiceProduct(
      command.businessDispatchSubtype,
    );
    const partnerContext = this.resolvePartnerBookingContext(
      command,
      tenantId,
      identity,
    );

    if (!options?.isImmediateReferral) {
      this.assertBookingLeadTime(command.reservationWindowStart);
    }
    const pickup = this.resolveTenantAddressPayload(
      tenantId,
      command.pickupAddressId ?? null,
      command.pickup,
      "pickup",
      directory,
    );
    const dropoff = this.resolveTenantAddressPayload(
      tenantId,
      command.dropoffAddressId ?? null,
      command.dropoff,
      "dropoff",
      directory,
    );
    const resolvedPassenger = this.resolveTenantPassengerProfile(
      tenantId,
      command.passengerId ?? null,
      command.passenger,
      directory,
    );
    // PARTNER-BOOKING-CANCEL-20261209 (R4): the card-embed/travel/insurance
    // booking BFF never supplies command.passenger.passengerId, so without
    // this the order has no durable owner and assertPartnerOrderIdentityAsync
    // cannot tell this passenger's booking apart from any other referral
    // passenger sharing the same entry/program/tenant. The verified identity
    // (never the browser-supplied command body) is the only trustworthy
    // source for that binding.
    const passenger =
      !resolvedPassenger.passengerId &&
      identity?.realm === "partner" &&
      identity.actorType === "referral_passenger"
        ? {
            ...resolvedPassenger,
            passengerId: identity.drtsPassengerId ?? identity.actorId ?? null,
          }
        : resolvedPassenger;

    const now = new Date().toISOString();
    const orderId = randomUUID();
    const bookingId = `booking-${randomUUID()}`;
    const bookingWindow = this.computeBookingWindows(
      command.businessDispatchSubtype,
      command.reservationWindowStart,
    );
    const reservationHoldId = randomUUID();
    const order: OwnedOrderRecord = {
      ...(command.mapFallbackReview?.reasonCode
        ? { mapFallbackReview: { ...command.mapFallbackReview } }
        : {}),
      ...(command.partnerBookingDetails
        ? {
            partnerBookingDetails: structuredClone(
              command.partnerBookingDetails,
            ),
          }
        : {}),
      orderId,
      orderNo: this.nextOrderNo(),
      orderSource: "portal",
      orderDomain: "owned",
      tenantId,
      partnerId: partnerContext?.partnerId ?? null,
      partnerProgramId: partnerContext?.partnerProgramId ?? null,
      partnerEntrySlug: partnerContext?.partnerEntrySlug ?? null,
      eligibilityVerificationId:
        partnerContext?.eligibilityVerificationId ?? null,
      issuerAuthorizationRef: partnerContext?.issuerAuthorizationRef ?? null,
      passengerDisclosure: null,
      serviceBucket: "business_dispatch",
      dispatchSemantics: "reservation",
      businessDispatchSubtype: command.businessDispatchSubtype,
      status: "created",
      pickup,
      dropoff,
      passenger,
      bookingId,
      bookingType: "oneway",
      etaSnapshot: null,
      callId: null,
      recordingId: null,
      reservationWindowStart: command.reservationWindowStart,
      reservationWindowEnd: command.reservationWindowEnd,
      recurrenceRule: null,
      modifiableUntil: bookingWindow.modifiableUntil,
      cancelableUntil: bookingWindow.cancelableUntil,
      bookedBy: command.bookedBy
        ? {
            ...command.bookedBy,
          }
        : null,
      onsiteContact: command.onsiteContact
        ? {
            ...command.onsiteContact,
          }
        : null,
      costCenter: this.resolveTenantBookingCostCenter(
        tenantId,
        command.costCenter,
        directory,
      ),
      vehiclePreference: this.normalizeNullableText(command.vehiclePreference),
      benefitReference:
        this.normalizeNullableText(command.benefitReference) ??
        partnerContext?.benefitReference ??
        null,
      direction: command.direction ?? null,
      flightNo: this.normalizeNullableText(command.flightNo),
      terminal: this.normalizeNullableText(command.terminal),
      luggageCount: command.luggageCount ?? null,
      notes: this.normalizeNullableText(command.notes),
      fixedPrice: true,
      // Placeholder until quotedFareReady resolves below; every non-referral
      // path either overwrites these from the published tariff or throws
      // FARE_QUOTE_UNAVAILABLE before the order is ever persisted.
      quotedFare: { currency: PLATFORM_CURRENCY, amountMinor: 0 },
      quotedFareSource: "platform_pricing_rule",
      quotedFareRuleVersion: "",
      manualFareOverride: null,
      exceptionHold: null,
      proofRequirements: {
        minPhotoCount: command.minPhotoCount ?? 1,
        signoffRequired: command.signoffRequired ?? false,
        expenseProofRequired: command.expenseProofRequired ?? false,
      },
      approvalState: "not_required",
      approvalRequestIds: [],
      complianceFlags: [],
      cancelledAt: null,
      cancelReason: null,
      reservationHoldStatus: "requested",
      reservationHoldId,
      reservationHoldExpiresAt: command.reservationWindowStart,
      dispatchAttemptCount: 0,
      lastDispatchFailureReason: null,
      noSupplyEscalation: null,
      dispatchTimeout: null,
      createdAt: now,
      updatedAt: now,
    };

    // Partner-settlement products (travel_agency_transfer,
    // insurance_replacement_vehicle) are priced and paid by the partner
    // directly, never by the platform's published tariff, so they never had
    // (and still don't need) a tariff/geo-backed quote.
    const isPartnerSettledBilling =
      "defaultBillingMode" in bookingServiceProduct &&
      bookingServiceProduct.defaultBillingMode === "partner_settlement";

    if (isPartnerSettledBilling) {
      // These bookings are never platform-priced, so the shared placeholder
      // amount is kept (existing partner/tenant tooling reads a populated
      // quotedFare off every fixed-price booking), but it must never be
      // mislabeled as a real platform-rule price: billing falls back to the
      // driver task's recorded fare for settlement regardless of this
      // field, and nothing downstream should mistake it for a published
      // tariff.
      order.quotedFareSource = null;
      order.quotedFareRuleVersion = null;
    }

    // Non-referral tenant/partner bookings have no pre-verified server quote:
    // price them from the currently published tariff instead of a hardcoded
    // platform default. This can be async (tariff/route lookups), so the rest
    // of this method runs inside afterMaybePromise's continuation, which
    // stays fully synchronous when quotedFareReady isn't a Promise (e.g. the
    // verifiedServerQuote/referral path below, which keeps its own quote).
    const quotedFareReady: MaybePromise<void> =
      options?.verifiedServerQuote || isPartnerSettledBilling
        ? undefined
        : this.afterMaybePromise(
            this.resolveTenantBookingFareQuote(
              pickup,
              dropoff,
              command.reservationWindowStart,
              identity,
              requestId,
            ),
            (quote) => {
              order.quotedFare = quote.quotedFare;
              order.quotedFareRuleVersion = quote.quotedFareRuleVersion;
            },
          );

    return this.afterMaybePromise(quotedFareReady, () => {
      if (options?.verifiedServerQuote) {
        if (!this.ownedMobilityRepository?.isEnabled())
          throw new ApiRequestError(
            503,
            "FARE_QUOTE_UNAVAILABLE",
            "Referral storage is unavailable.",
          );
        const quote = options.verifiedServerQuote;
        order.fixedPrice = false;
        order.quotedFare = {
          currency: quote.currency,
          amountMinor: quote.estimatedMinMinor,
        };
        order.quotedFareSource = quote.quotedFareSource;
        order.quotedFareRuleVersion = quote.quotedFareRuleVersion;
        order.referralPassengerLifecycle = {
          ...options.referralPassengerLifecyclePatch,
          quote,
        };
      }

      this.applyServiceAreaCreationPolicy(
        order,
        this.resolveBookingSpatialAuditContext(order, identity),
        requestId,
      );
      const bookingTraceLog = (
        options?.verifiedServerQuote
          ? this.buildTraceLog.bind(this)
          : this.appendTrace.bind(this)
      )(order.orderId, "tenant.booking_created", {
        bookingId,
        businessDispatchSubtype: order.businessDispatchSubtype,
        dispatchSemantics: order.dispatchSemantics,
      });
      const holdTraceLog = (
        options?.verifiedServerQuote
          ? this.buildTraceLog.bind(this)
          : this.appendTrace.bind(this)
      )(order.orderId, "reservation.hold.created", {
        bookingId,
        reservationHoldId,
        holdState: order.reservationHoldStatus,
        confirmationWindowMinutes: bookingWindow.confirmationWindowMinutes,
      });
      const finalizeCreation = (
        previousApprovalState: TenantBookingApprovalState,
        approvalRequest: TenantBookingApprovalRequestRecord | null,
        persistOrderWrite = true,
      ): MaybePromise<TenantBookingResult> => {
        order.approvalRequestIds = approvalRequest
          ? [approvalRequest.approvalRequestId]
          : [];
        if (options?.verifiedServerQuote)
          this.dispatchTraceLogs = [
            bookingTraceLog,
            holdTraceLog,
            ...this.dispatchTraceLogs,
          ];
        this.orders = [this.stampServiceProductCode(order), ...this.orders];
        if (persistOrderWrite) {
          this.persistChanges(
            {
              orders: [order],
              dispatchTraceLogs: [bookingTraceLog, holdTraceLog],
            },
            "create_tenant_booking",
          );
        }
        this.recordAudit(
          {
            actorId: null,
            actorType: "tenant_admin",
            tenantId: order.tenantId,
            moduleName: "order",
            actionName: "create_tenant_booking",
            resourceType: "booking",
            resourceId: bookingId,
            newValuesSummary: {
              orderId,
              subtype: order.businessDispatchSubtype,
              status: order.status,
              approvalState: order.approvalState,
              approvalRequestIds: order.approvalRequestIds,
              partnerId: order.partnerId,
              partnerProgramId: order.partnerProgramId,
              partnerEntrySlug: order.partnerEntrySlug,
              eligibilityVerificationId: order.eligibilityVerificationId,
              issuerAuthorizationRef: order.issuerAuthorizationRef,
              benefitReference: order.benefitReference,
            },
          },
          requestId,
        );
        this.recordBookingApprovalStateChanged(
          order,
          previousApprovalState,
          requestId,
        );
        void this.publishTenantOrderWebhook(
          order,
          "order.created",
          order.createdAt,
        );
        void this.opsDispatchEventsService?.publishOrderCreated(
          this.cloneOrder(order),
          requestId,
        );
        return {
          orderId,
          bookingId,
          serviceBucket: "business_dispatch",
          businessDispatchSubtype: order.businessDispatchSubtype!,
          dispatchSemantics: "reservation",
          status: order.status,
          replayed: false,
        };
      };

      const writeReferralRoute = async (tx?: OwnedMobilityQueryExecutor) => {
        if (!options?.writeReferralNotificationRoute) return;
        const route = await resolveOrderPartnerNotificationRoute(
          order,
          identity,
          this.partnerUserIdentityLinkRepository,
          this.tenantPartnerService,
        );
        if (!route && options?.verifiedServerQuote)
          throw new ApiRequestError(
            503,
            "FARE_QUOTE_UNAVAILABLE",
            "Referral notification identity could not be resolved.",
          );
        if (route) {
          const stored =
            await this.ownedMobilityRepository?.writeOrderPartnerNotificationRoute(
              route,
              tx,
            );
          if (options?.verifiedServerQuote && !stored)
            throw new ApiRequestError(
              503,
              "FARE_QUOTE_UNAVAILABLE",
              "Referral notification route could not be persisted.",
            );
        }
      };
      const finalizeWithRoute = (
        previous: TenantBookingApprovalState,
        approval: TenantBookingApprovalRequestRecord | null,
      ) =>
        options?.writeReferralNotificationRoute
          ? writeReferralRoute().then(() =>
              finalizeCreation(previous, approval),
            )
          : finalizeCreation(previous, approval);

      const previousApprovalState = order.approvalState;
      const governanceSnapshot = this.captureTenantGovernanceSnapshot();
      const applyPassengerDisclosure = () =>
        this.refreshPassengerDisclosureSnapshot(order, false, {
          channel: this.resolvePassengerDisclosureChannel(order, identity),
        });
      const applyGovernance = (
        tx?: OwnedMobilityQueryExecutor | null,
        afterCommit?: Array<() => void | Promise<void>>,
      ) =>
        this.afterMaybePromise(
          this.evaluateTenantBookingGovernance({
            tx: tx ?? null,
            order,
            operation: "create",
            ...(requestId ? { requestId } : {}),
          }),
          (evaluation) => {
            order.approvalState =
              this.resolveApprovalStateFromEvaluation(evaluation);
            return this.createApprovalRequestForOrder({
              tx: tx ?? null,
              ...(afterCommit ? { afterCommit } : {}),
              order,
              evaluation,
              ...(requestId ? { requestId } : {}),
            });
          },
        );

      if (
        this.ownedMobilityRepository?.isEnabled() &&
        (options?.verifiedServerQuote ||
          this.tenantPartnerService?.isPersistenceEnabled() ||
          (options?.writeReferralNotificationRoute &&
            this.partnerUserIdentityLinkRepository))
      ) {
        const afterCommit: Array<() => void | Promise<void>> = [];
        return (
          this.ownedMobilityRepository
            .withTransaction(async (tx) => {
              if (options?.verifiedServerQuote) {
                const quote = options.verifiedServerQuote;
                const key =
                  options.referralPassengerLifecyclePatch
                    ?.bookingIdempotencyKey;
                if (key) {
                  await this.ownedMobilityRepository!.lockReferralBookingIntent(
                    [
                      quote.tenantId,
                      quote.partnerId,
                      quote.partnerProgramId,
                      quote.entrySlug,
                      quote.drtsPassengerId,
                      key,
                    ],
                    tx,
                  );
                  if (
                    await this.ownedMobilityRepository!.findReferralOrderByIdempotencyKey(
                      quote,
                      key,
                      tx,
                    )
                  )
                    throw new ApiRequestError(
                      409,
                      "REFERRAL_BOOKING_COMMITTED",
                      "A booking for this intent has committed.",
                    );
                }
                const claimed =
                  await this.ownedMobilityRepository!.claimReferralFareQuoteSnapshot(
                    quote,
                    order.orderId,
                    tx,
                  );
                const acknowledgement = await this.requireReferralFeeAgreement(
                  claimed,
                  claimed,
                  tx,
                );
                const feeClock = await tx.query<{ now: Date | string }>(
                  "SELECT clock_timestamp() AS now",
                );
                const feeConfirmation = {
                  tenantId: claimed.tenantId,
                  partnerId: claimed.partnerId,
                  partnerProgramId: claimed.partnerProgramId,
                  entrySlug: claimed.entrySlug,
                  drtsPassengerId: claimed.drtsPassengerId,
                  orderId: order.orderId,
                  quoteId: claimed.quoteId,
                  disclosureVersion: acknowledgement.disclosureVersion,
                  contentHash: acknowledgement.contentHash,
                  quotedFareRuleVersion: claimed.quotedFareRuleVersion,
                  acknowledgedAt: acknowledgement.acknowledgedAt,
                  feeConfirmedAt: new Date(feeClock.rows[0]!.now).toISOString(),
                  summary: {
                    pickupAddress: claimed.pickupAddress,
                    dropoffAddress: claimed.dropoffAddress,
                    requestedScheduledAt: claimed.requestedScheduledAt,
                    vehicleType: claimed.vehicleType,
                    estimatedMin: claimed.estimatedMin,
                    estimatedMax: claimed.estimatedMax,
                  },
                };
                await this.ownedMobilityRepository!.insertReferralOrderFeeConfirmation(
                  feeConfirmation,
                  tx,
                );
                order.referralPassengerLifecycle = {
                  ...order.referralPassengerLifecycle,
                  quote: claimed,
                  confirmedAt: claimed.consumedAt!,
                  feeConfirmation,
                };
              }
              await applyPassengerDisclosure();
              const approvalRequest = await applyGovernance(
                this.tenantPartnerService?.isPersistenceEnabled() ? tx : null,
                afterCommit,
              );
              await this.ownedMobilityRepository!.persistOrderWorkflow(tx, {
                orders: [this.cloneOrder(order)],
                dispatchTraceLogs: [bookingTraceLog, holdTraceLog],
              });
              await writeReferralRoute(tx);
              if (command.passengerDisclosureAcknowledgement) {
                await this.acknowledgePassengerDisclosure(
                  tenantId,
                  bookingId,
                  command.passengerDisclosureAcknowledgement,
                  identity,
                  requestId,
                  {
                    order,
                    tx,
                    refreshDisclosure: false,
                  },
                );
              }
              return approvalRequest;
            })
            .catch((error) => {
              // The DB transaction rolls back persisted rows, but the in-memory
              // governance state (quota ledger / approval requests) is mutated
              // eagerly during reservation. Restore the pre-booking snapshot so a
              // rejected booking (e.g. APPROVAL_NO_RESOLVABLE_APPROVERS or a quota
              // hard block) leaves no residue in the in-memory read models.
              this.restoreTenantGovernanceSnapshot(governanceSnapshot);
              throw error;
            })
            // Publish into the in-memory order feed and dispatch events only after
            // commit: readers must not race the frozen route/sequence setup.
            .then(async (approvalRequest) => {
              const result = await finalizeCreation(
                previousApprovalState,
                approvalRequest,
                false,
              );
              for (const effect of afterCommit) {
                await effect();
              }
              return result;
            })
        );
      }

      return this.withRollback(
        () =>
          this.afterMaybePromise(applyPassengerDisclosure(), () =>
            this.afterMaybePromise(applyGovernance(null), (approvalRequest) => {
              return command.passengerDisclosureAcknowledgement
                ? this.afterMaybePromise(
                    this.acknowledgePassengerDisclosure(
                      tenantId,
                      bookingId,
                      command.passengerDisclosureAcknowledgement,
                      identity,
                      requestId,
                      {
                        order,
                        refreshDisclosure: false,
                      },
                    ),
                    () =>
                      finalizeWithRoute(previousApprovalState, approvalRequest),
                  )
                : finalizeWithRoute(previousApprovalState, approvalRequest);
            }),
          ),
        () => this.restoreTenantGovernanceSnapshot(governanceSnapshot),
      );
    });
  }

  async previewTenantBookingFare(
    command: CreateTenantBookingCommand,
    tenantId: string,
    identity: BootstrapRequestIdentity | null,
    requestId?: string,
  ) {
    if (!identity?.actorId) {
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "AUTH_REQUIRED",
        "Tenant authentication is required.",
      );
    }
    this.assertTenantAccessScope(tenantId, identity);
    if (
      command?.businessDispatchSubtype !== "enterprise_dispatch" ||
      typeof command.pickup?.address !== "string" ||
      typeof command.dropoff?.address !== "string" ||
      typeof command.passenger?.name !== "string" ||
      typeof command.passenger?.phone !== "string" ||
      typeof command.reservationWindowEnd !== "string" ||
      !isIso8601InstantWithTimezone(command.reservationWindowEnd) ||
      !isIso8601InstantWithTimezone(command.reservationWindowStart) ||
      Date.parse(command.reservationWindowEnd) <=
        Date.parse(command.reservationWindowStart) ||
      [
        command.pickupAddressId,
        command.dropoffAddressId,
        command.passengerId,
        command.costCenter,
        command.vehiclePreference,
      ].some((value) => value != null && typeof value !== "string")
    ) {
      throw new ApiRequestError(
        400,
        "INVALID_BOOKING_DRAFT",
        "A valid enterprise booking draft is required.",
      );
    }
    this.requireActiveBookingServiceProduct(command.businessDispatchSubtype);
    this.assertBookingLeadTime(command.reservationWindowStart);
    const directory =
      this.hasTenantMasterReferences(command) &&
      this.tenantPartnerService?.isPersistenceEnabled()
        ? await this.tenantPartnerService.readTenantMasterDirectory(tenantId)
        : undefined;
    const costCenterCode = this.resolveTenantBookingCostCenter(
      tenantId,
      command.costCenter,
      directory,
    );
    const passenger = this.resolveTenantPassengerProfile(
      tenantId,
      command.passengerId ?? null,
      { name: command.passenger.name, phone: command.passenger.phone },
      directory,
    );
    const pickup = this.resolveTenantAddressPayload(
      tenantId,
      command.pickupAddressId ?? null,
      command.pickup,
      "pickup",
      directory,
    );
    const dropoff = this.resolveTenantAddressPayload(
      tenantId,
      command.dropoffAddressId ?? null,
      command.dropoff,
      "dropoff",
      directory,
    );
    const { quotedFare } = await this.resolveTenantBookingFareQuote(
      pickup,
      dropoff,
      command.reservationWindowStart,
      identity,
      requestId,
    );
    const inputSnapshot: TenantApprovalEvaluationInputSnapshot = {
      costCenterCode,
      businessDispatchSubtype: command.businessDispatchSubtype,
      reservationWindowStart: command.reservationWindowStart,
      reservationWindowEnd: command.reservationWindowEnd,
      passengerId: passenger.passengerId ?? null,
      passengerRole: passenger.roles?.[0] ?? null,
      amountMinor: quotedFare.amountMinor,
      currency: quotedFare.currency,
      vehiclePreference: this.normalizeNullableText(command.vehiclePreference),
      partnerEntrySlug: null,
      eligibilityVerificationId: null,
      signoffRequired: command.signoffRequired === true,
      expenseProofRequired: command.expenseProofRequired === true,
    };
    return { quotedFare, inputSnapshot };
  }

  /**
   * Guard is intentionally synchronous (not declared `async`) so that
   * callers without the published-tariff/geo infra wired up (the common
   * case in unit-test harnesses that don't exercise pricing) get an
   * immediate thrown ApiRequestError instead of a rejected Promise --
   * matching createTenantBooking's pre-existing MaybePromise contract.
   */
  private resolveTenantBookingFareQuote(
    pickup: AddressPayload,
    dropoff: AddressPayload,
    pricingAt: string,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ): MaybePromise<{ quotedFare: MoneyAmount; quotedFareRuleVersion: string }> {
    if (!this.referralFareRepository || !this.passengerRouteGeoService)
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Enterprise fare calculation is unavailable.",
      );
    return this.computeTenantBookingFareQuote(
      pickup,
      dropoff,
      pricingAt,
      identity,
      requestId,
    );
  }

  private async computeTenantBookingFareQuote(
    pickup: AddressPayload,
    dropoff: AddressPayload,
    pricingAt: string,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ): Promise<{ quotedFare: MoneyAmount; quotedFareRuleVersion: string }> {
    const resolvePoint = async (address: AddressPayload) => {
      if (
        typeof address.lat === "number" &&
        Number.isFinite(address.lat) &&
        typeof address.lng === "number" &&
        Number.isFinite(address.lng)
      )
        return { lat: address.lat, lng: address.lng };
      const resolved = await this.passengerRouteGeoService!.resolve(
        {
          addressText: address.address,
          surface: "tenant_portal",
          selectedByActorId: identity?.actorId ?? null,
        },
        requestId,
      );
      return { lat: resolved.address.lat, lng: resolved.address.lng };
    };
    const [origin, destination] = await Promise.all([
      resolvePoint(pickup),
      resolvePoint(dropoff),
    ]);
    if (
      ![origin.lat, origin.lng, destination.lat, destination.lng].every(
        (n) => typeof n === "number" && Number.isFinite(n),
      )
    )
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Both actual route coordinates are required.",
      );
    const tariff =
      await this.referralFareRepository!.publishedTariff(pricingAt);
    if (!tariff)
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "No published fare covers the pickup time.",
      );
    const route = await this.passengerRouteGeoService!.route({
      origin,
      destination,
      travelMode: "drive",
      requestedByActorId: identity?.actorId ?? null,
    });
    let estimate;
    try {
      estimate = estimateFare(tariff, { ...route, scheduledAt: pricingAt });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Approved tariff or route metrics are unavailable.",
      );
    }
    const amountMinor = BigInt(estimate.estimatedMin) * 100n;
    if (amountMinor > BigInt(Number.MAX_SAFE_INTEGER))
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Estimate exceeds monetary bounds.",
      );
    return {
      quotedFare: {
        currency: PLATFORM_CURRENCY,
        amountMinor: Number(amountMinor),
      },
      quotedFareRuleVersion: tariff.version,
    };
  }

  handleCallRecordingAttached(event: CallRecordingAttachmentEvent) {
    const orderId = event.write?.session?.linkedOrderId;
    if (event.write && orderId) {
      return this.readPhoneRecordingOrder(event.write, orderId).then((order) =>
        this.applyCallRecordingAttached(order, event),
      );
    }
    const current = this.orders.find(
      (candidate) => candidate.callId === event.callId,
    );
    if (!current) return;
    return this.applyCallRecordingAttached(this.cloneOrder(current), event);
  }

  private applyCallRecordingAttached(
    order: OwnedOrderRecord,
    event: CallRecordingAttachmentEvent,
  ): void | Promise<void> {
    // Legacy callbacks contain no immutable manifest version or verified
    // checkpoint. They cannot establish or replace voice evidence, nor open
    // its dispatch gate. Final recording evidence has its own journal path.
    if (order.voiceIntentId) {
      const traceLog = this.appendTrace(
        order.orderId,
        "voice.recording_evidence_exception",
        {
          callId: event.callId,
          reason: "unversioned_recording_callback",
        },
      );
      this.persistChanges(
        { dispatchTraceLogs: [traceLog] },
        "sync_call_recording_attachment_voice_exception",
      );
      return;
    }

    if (
      order.recordingId === event.recordingId &&
      order.complianceFlags.includes("recording_bound") &&
      order.status !== "recording_pending"
    )
      return;

    const now = new Date().toISOString();
    order.recordingId = event.recordingId;
    order.updatedAt = now;
    if (order.status === "recording_pending") {
      order.status = "ready_for_dispatch";
    }
    if (!order.complianceFlags.includes("recording_bound")) {
      order.complianceFlags = [
        ...order.complianceFlags.filter((flag) => flag !== "recording_pending"),
        "recording_bound",
      ];
    }

    const traceLog = this.buildPhoneTrace(
      order.orderId,
      "callcenter.recording_bound",
      {
        callId: event.callId,
        recordingId: event.recordingId,
        providerRecordingRef: event.providerRecordingRef,
        recordingUrl: event.recordingUrl,
        startedAt: event.startedAt,
        endedAt: event.endedAt,
      },
    );
    return this.commitPhoneRecordingUpdate(order, traceLog, event.write, () => {
      this.recordAudit(
        {
          actorId: event.agentId,
          actorType: "ops_user",
          tenantId: null,
          moduleName: "callcenter",
          actionName: "bind_recording_to_phone_order",
          resourceType: "order",
          resourceId: order.orderId,
          newValuesSummary: {
            callId: event.callId,
            recordingId: event.recordingId,
            status: order.status,
          },
        },
        event.requestId,
      );
    });
  }

  /**
   * SD §8.4: the legacy recording-state callback cannot be applied blindly
   * to a voice-originated order (`order.voiceIntentId` set) -- it must not
   * clear a newer, already-bound recording index, and must never regress a
   * dispatch-committed order back to `recording_pending` (only pre-dispatch
   * demotion is meaningful; a mid-trip recording failure is an evidence
   * exception, not an order-lifecycle rollback). Non-voice orders keep the
   * exact original synchronous behavior (SD §7.4: "非 voice call 保留既有人工
   * 行為").
   */
  handleCallRecordingStateChanged(
    event: CallRecordingStateChangeEvent,
  ): void | Promise<void> {
    if (event.write) {
      return this.readPhoneRecordingOrder(
        event.write,
        event.linkedOrderId,
      ).then((order) => this.applyCallRecordingStateChanged(order, event));
    }
    const current = this.orders.find(
      (candidate) => candidate.orderId === event.linkedOrderId,
    );
    if (!current) return;
    return this.applyCallRecordingStateChanged(this.cloneOrder(current), event);
  }

  private applyCallRecordingStateChanged(
    order: OwnedOrderRecord,
    event: CallRecordingStateChangeEvent,
  ): void | Promise<void> {
    if (order.voiceIntentId) {
      // Losing the durable repository must not fall through to the legacy
      // in-memory writer and erase established voice evidence/order progress.
      if (!this.ownedMobilityRepository?.isEnabled()) {
        this.logger.warn(
          "Voice recording callback deferred: durable repository unavailable",
        );
        return;
      }
      // Returned (not just fired) so callers that care -- e.g. tests -- can
      // await completion; existing fire-and-forget callers (the
      // synchronous callcenter listener wiring) simply ignore the return
      // value, and the internal .catch means this never rejects.
      if (event.write)
        return this.handleVoiceCallRecordingStateChanged(order, event);
      return this.handleVoiceCallRecordingStateChanged(order, event).catch(
        (error) => {
          this.logger.warn(
            `Voice-aware recording state sync failed for order ${order.orderId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        },
      );
    }

    const now = new Date().toISOString();
    order.updatedAt = now;

    if (event.recordingState === "ready") {
      return;
    }

    order.recordingId = null;
    order.status = "recording_pending";
    order.complianceFlags = [
      ...order.complianceFlags.filter(
        (flag) =>
          flag !== "recording_bound" &&
          flag !== "recording_pending" &&
          flag !== "recording_missing",
      ),
      event.recordingState === "missing"
        ? "recording_missing"
        : "recording_pending",
    ];

    const traceLog = this.buildPhoneTrace(
      order.orderId,
      "callcenter.recording_state_changed",
      {
        callId: event.callId,
        recordingState: event.recordingState,
        linkedOrderId: event.linkedOrderId,
      },
    );
    return this.commitPhoneRecordingUpdate(order, traceLog, event.write);
  }

  private static readonly PRE_DISPATCH_RECORDING_GATE_STATUSES = new Set<
    OwnedOrderRecord["status"]
  >(["created", "recording_pending", "ready_for_dispatch"]);

  /**
   * Voice-aware counterpart of the branch above, CAS-protected through
   * `commitVoiceOrderMutation` (SD §7.5 UoW requirement). A cheap read of
   * the in-memory snapshot decides whether this event can possibly apply
   * before paying for a transaction; the authoritative decision is made
   * again inside `prepare` against the row locked `FOR UPDATE`, so a
   * concurrent writer between the two checks cannot cause an incorrect
   * apply.
   */
  private async handleVoiceCallRecordingStateChanged(
    order: OwnedOrderRecord,
    event: CallRecordingStateChangeEvent,
  ): Promise<void> {
    if (event.recordingState === "ready") {
      return;
    }

    const alreadyHasNewerIndex = (candidate: OwnedOrderRecord) =>
      Boolean(candidate.recordingId) &&
      candidate.complianceFlags.includes("recording_bound");
    const isPastPreDispatch = (candidate: OwnedOrderRecord) =>
      !OwnedMobilityService.PRE_DISPATCH_RECORDING_GATE_STATUSES.has(
        candidate.status,
      );

    if (isPastPreDispatch(order) || alreadyHasNewerIndex(order)) {
      const traceLog = this.appendTrace(
        order.orderId,
        "voice.recording_evidence_exception",
        {
          callId: event.callId,
          recordingState: event.recordingState,
          linkedOrderId: event.linkedOrderId,
          reason: isPastPreDispatch(order)
            ? "order_progressed"
            : "newer_recording_bound",
        },
      );
      this.persistChanges(
        { dispatchTraceLogs: [traceLog] },
        "sync_call_recording_state_voice_exception",
      );
      return;
    }

    const outcome = await this.commitVoiceOrderMutation<
      "applied" | "order_progressed" | "newer_recording_bound"
    >(order.orderId, "callcenter.recording_state_changed", (current) => {
      if (isPastPreDispatch(current)) {
        return { order: current, result: "order_progressed" };
      }
      if (alreadyHasNewerIndex(current)) {
        return { order: current, result: "newer_recording_bound" };
      }
      const next: OwnedOrderRecord = {
        ...current,
        recordingId: null,
        status: "recording_pending",
        complianceFlags: [
          ...current.complianceFlags.filter(
            (flag) =>
              flag !== "recording_bound" &&
              flag !== "recording_pending" &&
              flag !== "recording_missing",
          ),
          event.recordingState === "missing"
            ? "recording_missing"
            : "recording_pending",
        ],
        updatedAt: new Date().toISOString(),
      };
      return { order: next, result: "applied" };
    });

    const traceLog = this.appendTrace(
      order.orderId,
      outcome === "applied"
        ? "callcenter.recording_state_changed"
        : "voice.recording_evidence_exception",
      {
        callId: event.callId,
        recordingState: event.recordingState,
        linkedOrderId: event.linkedOrderId,
        ...(outcome === "applied" ? {} : { reason: outcome }),
      },
    );
    this.persistChanges(
      { dispatchTraceLogs: [traceLog] },
      "sync_call_recording_state_voice",
    );
  }

  listOrders() {
    return this.orders.map((order) => this.cloneOrder(order));
  }

  // Public HTTP reads use committed rows. Synchronous internal callers retain
  // their original contract; a database miss/error must never revive a cache.
  /** `window` narrows the read to open orders plus closed ones created on or
   * after `createdSince` (Ops working lists), or just the open orders for
   * the dashboard. Omitted: every order. */
  async listOrdersForRead(
    orderIds?: readonly string[],
    window?: OpenOrRecentWindow | "open",
  ) {
    const orders = this.ownedMobilityRepository?.isEnabled()
      ? await this.ownedMobilityRepository.listOrdersForRead(orderIds, window)
      : this.orders.filter(
          (order) =>
            (!orderIds || orderIds.includes(order.orderId)) &&
            (!window || isOrderOpenOrRecent(order, window)),
        );
    return orders.map((order) => this.cloneOrder(order));
  }

  /** What `listOrdersForRead(undefined, window)` returns, one order at a time,
   * for the reply that carries the complete list. */
  async *streamOrdersForRead(
    window?: OpenOrRecentWindow | "open",
  ): AsyncGenerator<OwnedOrderRecord, void, undefined> {
    if (!this.ownedMobilityRepository?.isEnabled()) {
      yield* await this.listOrdersForRead(undefined, window);
      return;
    }
    for await (const order of this.ownedMobilityRepository.streamOrdersForRead(
      window,
    )) {
      yield this.cloneOrder(order);
    }
  }

  async getOrderForRead(orderId: string) {
    if (!this.ownedMobilityRepository?.isEnabled())
      return this.getOrder(orderId);
    const order = await this.ownedMobilityRepository.findOrderById(orderId);
    if (!order)
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "ORDER_NOT_FOUND",
        "Order was not found.",
      );
    return this.cloneOrder(order);
  }

  /** Refresh only the target aggregate before entering the unchanged command
   * implementation. Its row/resource locks and ownership checks remain authoritative.
   *
   * `preparedServiceBuckets` is for batch reads that refresh many orders in one
   * request (the Fleet case list): each service bucket's dispatch supply is
   * prepared once per batch instead of once per order. Commands omit it. */
  async prepareOrderAction(
    key: { orderId: string } | { taskId: string } | { dispatchJobId: string },
    options: { preparedServiceBuckets?: Set<string> } = {},
  ) {
    if (!this.ownedMobilityRepository?.isEnabled()) return;
    await Promise.all([...this.pendingWorkflowWrites]);
    const context =
      await this.ownedMobilityRepository.loadOrderActionContext(key);
    if (!context) {
      if ("taskId" in key)
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "DRIVER_TASK_NOT_FOUND",
          "Driver task was not found.",
        );
      if ("dispatchJobId" in key)
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "DISPATCH_JOB_NOT_FOUND",
          "Dispatch job was not found.",
        );
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "ORDER_NOT_FOUND",
        "Order was not found.",
      );
    }
    const orderId = context.orders[0]!.orderId;
    const serviceBucket = context.orders[0]!.serviceBucket;
    if (!options.preparedServiceBuckets?.has(serviceBucket)) {
      await this.regulatoryRegistryService.prepareDispatchSupply?.(
        serviceBucket,
      );
      options.preparedServiceBuckets?.add(serviceBucket);
    }
    const replace = <T extends { orderId: string }>(
      current: T[],
      committed: T[],
    ) => [
      ...structuredClone(committed),
      ...current.filter((row) => row.orderId !== orderId),
    ];
    this.orders = replace(this.orders, context.orders);
    this.dispatchJobs = replace(this.dispatchJobs, context.dispatchJobs);
    this.dispatchAttempts = replace(
      this.dispatchAttempts,
      context.dispatchAttempts,
    );
    this.dispatchAssignments = replace(
      this.dispatchAssignments,
      context.dispatchAssignments,
    );
    this.driverTasks = replace(this.driverTasks, context.driverTasks);
    this.dispatchTraceLogs = replace(
      this.dispatchTraceLogs,
      context.dispatchTraceLogs,
    );
    this.passengerDisclosureSnapshots = replace(
      this.passengerDisclosureSnapshots,
      context.passengerDisclosureSnapshots,
    );
  }

  getOrder(orderId: string, identity?: BootstrapRequestIdentity | null) {
    const order = this.requireOrder(orderId);
    this.assertPartnerOrderIdentity(identity, order);
    return this.cloneOrder(order);
  }

  async resolvePersistedOrder(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ) {
    let order = this.orders.find(
      (candidateOrder) => candidateOrder.orderId === orderId,
    );
    if (this.ownedMobilityRepository?.isEnabled()) {
      const persistedOrder =
        (await this.ownedMobilityRepository.findOrderById(orderId)) ??
        undefined;
      order = this.resolveAuthoritativeOrder(order, persistedOrder);
    }
    if (order) {
      const resolvedOrderId = order.orderId;
      this.orders = [
        this.cloneOrder(order),
        ...this.orders.filter(
          (candidateOrder) => candidateOrder.orderId !== resolvedOrderId,
        ),
      ];
    }
    if (!order) {
      order = this.requireOrder(orderId);
    }
    await this.assertPartnerOrderIdentityAsync(identity, order);
    return this.cloneOrder(order);
  }

  /** Fresh normal partner display. No supply preparation, lifecycle or payment write. */
  async resolvePartnerOrderView(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<PartnerOrderReadRecord> {
    // Evaluate the final, ownership-checked snapshot, including any newer
    // repository state found while loading progress.
    const view = await this.resolvePartnerOrderWithProgress(orderId, identity);
    if (view.businessDispatchSubtype !== "credit_card_airport_transfer") {
      return view;
    }

    const cancellationWindow = this.referralCancellationWindow(view);
    // A legacy order can be readable without a passenger owner. The cancel
    // command requires a recorded owner for an individual passenger.
    try {
      this.assertPartnerCancelOwnership(identity, view);
    } catch (error) {
      if (
        !(error instanceof ApiRequestError) ||
        error.code !== "PARTNER_SCOPE_MISMATCH"
      ) {
        throw error;
      }
      cancellationWindow.canCancel = false;
    }
    return { ...view, cancellationWindow };
  }

  private async resolvePartnerOrderWithProgress(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<PartnerOrderReadRecord> {
    // Original ownership is checked before aggregate, identity or telemetry reads.
    let order = await this.resolvePersistedOrder(orderId, identity);
    const progress: PartnerOrderProgressRecord = {
      orderId,
      orderStatus: order.status,
      readAt: new Date().toISOString(),
      availability: "unavailable",
      reason: "source_unavailable",
      currentTask: null,
      driver: null,
      vehicle: null,
      location: {
        status: "unavailable",
        position: null,
        recordedAt: null,
        updatedAt: null,
        accuracyM: null,
      },
    };
    const repository = this.ownedMobilityRepository;
    if (!repository?.isEnabled()) return { ...order, progress };
    const context = await repository.loadOrderActionContext({ orderId });
    const snapshot = context?.orders.find((item) => item.orderId === orderId);
    if (!context || !snapshot)
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "PARTNER_PROGRESS_CONTEXT_UNAVAILABLE",
        "The persisted trip context is unavailable.",
      );
    await this.assertPartnerOrderIdentityAsync(identity, snapshot);
    order = this.cloneOrder(snapshot);
    progress.orderStatus = order.status;
    progress.availability = "available";
    progress.reason = null;
    progress.location.status = "not_live";
    const activeOrder = [
      "preassigned",
      "assigned",
      "driver_accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
      "proof_pending",
    ].includes(order.status);
    const activeTask = [
      "pending_acceptance",
      "accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
      "proof_pending",
    ];
    // Include every non-rejected/cancelled tuple, not only the first pair
    // that happens to be complete. A valid A must not hide a broken B.
    const relevantTasks = context.driverTasks.filter(
      (task) =>
        task.orderId === orderId &&
        (activeTask.includes(task.status) || task.status === "completed"),
    );
    const relevantAssignments = context.dispatchAssignments.filter(
      (assignment) =>
        assignment.orderId === orderId &&
        ["assigned", "accepted", "completed"].includes(assignment.status),
    );
    const matches = (
      task: DriverTaskRecord,
      assignment: DispatchAssignmentRecord,
    ) =>
      assignment.orderId === task.orderId &&
      assignment.taskId === task.taskId &&
      assignment.assignmentId === task.assignmentId &&
      assignment.dispatchJobId === task.dispatchJobId &&
      assignment.driverId === task.driverId &&
      assignment.vehicleId === task.vehicleId &&
      (task.status === "completed"
        ? assignment.status === "completed"
        : ["assigned", "accepted"].includes(assignment.status));
    const oneJob = (dispatchJobId: string) =>
      context.dispatchJobs.filter(
        (job) => job.orderId === orderId && job.dispatchJobId === dispatchJobId,
      ).length === 1;
    const complete =
      relevantTasks.length === relevantAssignments.length &&
      relevantTasks.every(
        (task) =>
          oneJob(task.dispatchJobId) &&
          relevantAssignments.filter((assignment) => matches(task, assignment))
            .length === 1,
      ) &&
      relevantAssignments.every(
        (assignment) =>
          oneJob(assignment.dispatchJobId) &&
          relevantTasks.filter((task) => matches(task, assignment)).length ===
            1,
      );
    const task = relevantTasks[0];
    const compatibleStage =
      !task ||
      (order.status === "completed" && task.status === "completed") ||
      (activeOrder && activeTask.includes(task.status));
    // A partial/orphan tuple or multiple candidates means unavailable display,
    // never a new dispatch guard or an arbitrary choice by timestamp/array order.
    if (!complete || relevantTasks.length > 1 || !compatibleStage) {
      progress.availability = "unavailable";
      progress.reason = "inconsistent_context";
      progress.location.status = "unavailable";
      return { ...order, progress };
    }
    if (!task) return { ...order, progress };
    progress.currentTask = {
      taskId: task.taskId,
      assignmentId: task.assignmentId,
      dispatchJobId: task.dispatchJobId,
      driverId: task.driverId,
      vehicleId: task.vehicleId,
      status: task.status,
      acceptedAt: task.acceptedAt,
      departedAt: task.departedAt,
      arrivedPickupAt: task.arrivedPickupAt,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    };
    const registry = this.receiptRegistryRepository;
    progress.driver = {
      driverId: task.driverId,
      driverSurname: null,
      driverSurnameSource: null,
      driverSurnameProfileUpdatedAt: null,
    };
    progress.vehicle = { vehicleId: task.vehicleId, plateNo: null };
    if (!registry?.isEnabled()) {
      progress.location.status = "unavailable";
      return { ...order, progress };
    }
    const [driver, vehicle] = await Promise.all([
      registry.lockDriver(task.driverId),
      registry.findVehicleById(task.vehicleId),
    ]);
    if (vehicle?.vehicleId === task.vehicleId)
      progress.vehicle.plateNo = vehicle.plateNo?.trim() || null;
    // The fresh reader clears a missing persisted profile; never split name or
    // fall back to the older in-memory declared-surname helper.
    if (
      driver?.driverId === task.driverId &&
      typeof this.regulatoryRegistryService
        .getDriverCompletionReceiptIdentity === "function"
    ) {
      const { surname } =
        await this.regulatoryRegistryService.getDriverCompletionReceiptIdentity(
          task.driverId,
        );
      if (surname) Object.assign(progress.driver, surname);
    }
    if (task.status === "completed" || order.status === "cancelled")
      return { ...order, progress };
    const location = await registry.findLatestDriverLocation(task.driverId);
    if (!location) {
      progress.location.status = "missing";
      return { ...order, progress };
    }
    const event = await registry.findDriverHeartbeatEventByRecordedAt(
      task.driverId,
      location.recordedAt,
      location.updatedAt,
    );
    if (
      location.driverId !== task.driverId ||
      !event ||
      event.driverId !== task.driverId ||
      event.vehicleId !== task.vehicleId ||
      event.taskId !== task.taskId ||
      event.recordedAt !== location.recordedAt ||
      event.receivedAt !== location.updatedAt ||
      event.lat !== location.lat ||
      event.lng !== location.lng ||
      event.accuracyM !== location.accuracyM ||
      !Number.isFinite(Date.parse(location.recordedAt)) ||
      !Number.isFinite(Date.parse(location.updatedAt)) ||
      !Number.isFinite(location.lat) ||
      Math.abs(location.lat) > 90 ||
      !Number.isFinite(location.lng) ||
      Math.abs(location.lng) > 180 ||
      (location.accuracyM !== null &&
        (!Number.isFinite(location.accuracyM) || location.accuracyM < 0))
    ) {
      progress.location.status = "context_mismatch";
      return { ...order, progress };
    }
    // Same freshness semantics as the existing registry tracking display.
    const status =
      Date.now() - Date.parse(location.updatedAt) > 90_000
        ? "stale"
        : location.accuracyM !== null && location.accuracyM > 100
          ? "low_accuracy"
          : "fresh";
    progress.location = {
      status,
      position:
        status === "fresh" ? { lat: location.lat, lng: location.lng } : null,
      recordedAt: location.recordedAt,
      updatedAt: location.updatedAt,
      accuracyM: location.accuracyM,
    };
    return { ...order, progress };
  }

  /**
   * A read of existing authorities only: never prepares supply, completes a task,
   * initializes payment or substitutes a quote for an actual/captured amount.
   */
  async getPartnerOrderReceipt(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<PartnerOrderReceiptRecord> {
    const initial = await this.resolvePersistedOrder(orderId, identity);
    const { receipt } = await this.readOwnedOrderReceipt(initial, (snapshot) =>
      this.assertPartnerOrderIdentityAsync(identity, snapshot),
    );
    return receipt;
  }

  async getTenantBookingReceipt(
    tenantId: string,
    bookingId: string,
    identity: BootstrapRequestIdentity | null,
  ) {
    const { order, actualFare, completedAt } =
      await this.readTenantBookingReceipt(tenantId, bookingId, identity);
    return {
      tenantId,
      bookingId,
      orderId: order.orderId,
      actualFare,
      completedAt,
    };
  }

  async getTenantBookingReceiptPdf(
    tenantId: string,
    bookingId: string,
    identity: BootstrapRequestIdentity | null,
  ): Promise<import("@drts/contracts").ReferralPassengerReceiptPdfDocument> {
    const { order, actualFare, completedAt } =
      await this.readTenantBookingReceipt(tenantId, bookingId, identity);
    const { renderBillingDocumentPdf } =
      await import("../billing-settlement/billing-document-pdf.renderer");
    const amount = new Intl.NumberFormat("en-TW", {
      style: "currency",
      currency: actualFare.currency,
      currencyDisplay: "code",
    }).format(actualFare.amountMinor / 100);
    const completionTime = new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: DEFAULT_PRODUCT_TIMEZONE,
    }).format(new Date(completedAt));
    const bytes = await renderBillingDocumentPdf([
      "DRTS 企業派車乘車明細 / Enterprise trip receipt",
      "非正式稅務憑證 / Not an official tax receipt",
      "",
      `預約 / Booking: ${bookingId}`,
      `訂單 / Order: ${order.orderNo}`,
      `乘客 / Passenger: ${order.passenger.name}`,
      `上車 / Pickup: ${order.pickup.address}`,
      `下車 / Drop-off: ${order.dropoff.address}`,
      `完成時間 / Completed (Taipei): ${completionTime}`,
      `實際車資 / Actual fare: ${amount}`,
      ...(order.costCenter
        ? [`成本中心 / Cost center: ${order.costCenter}`]
        : []),
    ]);
    return {
      orderId: order.orderId,
      fileName: `receipt-${order.orderId}.pdf`,
      mimeType: "application/pdf",
      contentBase64: bytes.toString("base64"),
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      formalTaxReceipt: false,
    };
  }

  private async readTenantBookingReceipt(
    tenantId: string,
    bookingId: string,
    identity: BootstrapRequestIdentity | null,
  ) {
    if (!identity?.actorId) {
      throw new ApiRequestError(
        401,
        "AUTH_REQUIRED",
        "Tenant authentication is required.",
      );
    }
    this.assertTenantAccessScope(tenantId, identity);
    function assertOwnership(
      order: OwnedOrderRecord | null,
    ): asserts order is OwnedOrderRecord {
      if (
        !order ||
        order.bookingId !== bookingId ||
        order.tenantId !== tenantId
      ) {
        throw new ApiRequestError(
          404,
          "BOOKING_NOT_FOUND",
          "Booking was not found.",
        );
      }
      if (
        order.orderSource !== "portal" ||
        order.orderDomain !== "owned" ||
        order.serviceBucket !== "business_dispatch" ||
        order.partnerId ||
        order.partnerProgramId ||
        order.partnerEntrySlug
      ) {
        throw new ApiRequestError(
          409,
          "TENANT_RECEIPT_UNAVAILABLE",
          "This booking channel does not issue a tenant receipt.",
        );
      }
    }
    const repository = this.ownedMobilityRepository;
    if (!repository?.isEnabled()) {
      throw new ApiRequestError(
        503,
        "TENANT_RECEIPT_CONTEXT_UNAVAILABLE",
        "The persisted receipt context is unavailable.",
      );
    }
    const initial = await repository.findOrderByBookingId(bookingId, tenantId);
    assertOwnership(initial);
    const { order, receipt } = await this.readOwnedOrderReceipt(
      initial,
      assertOwnership,
      false,
    );
    const actualFare = receipt.completion?.actualFare;
    const completedAt = receipt.completion?.completedAt;
    if (!actualFare || !completedAt) {
      throw new ApiRequestError(
        409,
        "TENANT_RECEIPT_UNAVAILABLE",
        "The actual trip fare or completion time has not been recorded.",
      );
    }
    return { order, actualFare, completedAt };
  }

  private async readOwnedOrderReceipt(
    initial: OwnedOrderRecord,
    assertSnapshot: (order: OwnedOrderRecord) => void | Promise<void>,
    includePayment = true,
  ): Promise<{ order: OwnedOrderRecord; receipt: PartnerOrderReceiptRecord }> {
    let order = initial;
    const { orderId } = initial;
    let completion: PartnerOrderReceiptRecord["completion"] = null;
    const money = (
      value: MoneyAmount | null | undefined,
    ): MoneyAmount | null => {
      if (
        !value ||
        !Number.isSafeInteger(value.amountMinor) ||
        value.amountMinor < 0 ||
        typeof value.currency !== "string" ||
        !value.currency.trim()
      )
        return null;
      return {
        amountMinor: value.amountMinor,
        currency: normalisePlatformCurrency(value.currency),
      };
    };
    const nonnegative = (value: number | null | undefined) =>
      typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : null;

    if (this.ownedMobilityRepository?.isEnabled()) {
      const context = await this.ownedMobilityRepository.loadOrderActionContext(
        { orderId },
      );
      const snapshot = context?.orders.find(
        (candidate) => candidate.orderId === orderId,
      );
      if (!context || !snapshot)
        throw new ApiRequestError(
          HttpStatus.SERVICE_UNAVAILABLE,
          includePayment
            ? "PARTNER_RECEIPT_CONTEXT_UNAVAILABLE"
            : "TENANT_RECEIPT_CONTEXT_UNAVAILABLE",
          "The persisted receipt context is unavailable.",
        );
      // The aggregate can be fresher than the first read. Use its actual owner.
      await assertSnapshot(snapshot);
      order = snapshot;
      if (order.status === "completed") {
        const matchingTasks = context.driverTasks.filter(
          (task) =>
            task.status === "completed" &&
            task.orderId === order.orderId &&
            context.dispatchAssignments.some(
              (assignment) =>
                assignment.status === "completed" &&
                assignment.orderId === order.orderId &&
                assignment.taskId === task.taskId &&
                assignment.assignmentId === task.assignmentId &&
                assignment.dispatchJobId === task.dispatchJobId &&
                assignment.driverId === task.driverId &&
                assignment.vehicleId === task.vehicleId &&
                context.dispatchJobs.some(
                  (job) =>
                    job.dispatchJobId === task.dispatchJobId &&
                    job.orderId === order.orderId,
                ),
            ),
        );
        // An ambiguous/legacy completion remains missing instead of picking an
        // arbitrary old task or deriving its amount from the quote.
        const task = matchingTasks.length === 1 ? matchingTasks[0] : undefined;
        if (task) {
          const captured = task.actualFareBreakdown;
          const breakdown =
            captured &&
            [
              captured.startMinor,
              captured.distanceMinor,
              captured.delayMinor,
              captured.nightMinor,
            ].every((value) => Number.isSafeInteger(value) && value >= 0)
              ? { ...captured }
              : null;
          completion = {
            taskId: task.taskId,
            assignmentId: task.assignmentId,
            dispatchJobId: task.dispatchJobId,
            driverId: task.driverId,
            vehicleId: task.vehicleId,
            completedAt:
              task.completedAt && Number.isFinite(Date.parse(task.completedAt))
                ? task.completedAt
                : null,
            actualFare: money(task.fare),
            actualFareBreakdown: breakdown,
            actualDistanceKm: nonnegative(task.actualDistanceKm),
            actualDurationSec: nonnegative(task.actualDurationSec),
          };
        }
      }
    }

    let payment: PartnerOrderReceiptRecord["payment"] = {
      availability: "unavailable",
      status: null,
      amount: null,
    };
    if (includePayment && this.multiTaxiRepository?.isEnabled()) {
      // Errors intentionally propagate. A failed read is not an empty ledger.
      const ledger =
        await this.multiTaxiRepository.findPassengerPayment(orderId);
      payment = ledger
        ? {
            availability: "available",
            status: ledger.status,
            amount: money(ledger.amount),
          }
        : { availability: "not_recorded", status: null, amount: null };
    }
    return {
      order,
      receipt: {
        orderId: order.orderId,
        bookingId: order.bookingId,
        orderNo: order.orderNo,
        orderStatus: order.status,
        quotedFare: money(order.quotedFare),
        completion,
        payment,
      },
    };
  }

  getPassengerAssignmentDisclosure(orderId: string) {
    const snapshot = this.findPassengerAssignmentDisclosure(orderId);
    if (!snapshot) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "PASSENGER_DISCLOSURE_NOT_READY",
        "Passenger assignment disclosure is not ready.",
        { orderId },
      );
    }
    return snapshot;
  }

  findPassengerAssignmentDisclosure(orderId: string) {
    const snapshot = this.passengerDisclosureSnapshots.find(
      (candidate) =>
        candidate.orderId === orderId && candidate.supersededAt === null,
    );
    return snapshot ? this.clonePassengerDisclosureSnapshot(snapshot) : null;
  }

  /** Passenger reads must see assignments committed by another API/worker.
   * A durable absence also replaces a stale local disclosure. */
  async resolvePersistedPassengerAssignmentDisclosure(orderId: string) {
    if (!this.ownedMobilityRepository?.isEnabled()) {
      return this.findPassengerAssignmentDisclosure(orderId);
    }
    const snapshot =
      await this.ownedMobilityRepository.findCurrentPassengerAssignmentDisclosure(
        orderId,
      );
    return snapshot ? this.clonePassengerDisclosureSnapshot(snapshot) : null;
  }

  /** Read the assigned Driver's current values without rewriting the atomic
   * disclosure captured by the assignment transaction. */
  async resolvePassengerRideTracking(
    order: OwnedOrderRecord,
    assignment: PassengerDispatchDisclosureSnapshot | null,
  ): Promise<PassengerRideTracking | null> {
    if (
      !assignment ||
      !assignment.assignmentId ||
      !assignment.driver?.driverId ||
      !assignment.vehicle?.vehicleId ||
      ![
        "assigned",
        "driver_accepted",
        "enroute_pickup",
        "arrived_pickup",
        "on_trip",
      ].includes(order.status)
    )
      return null;
    const missing: PassengerRideTracking = {
      assignmentId: assignment.assignmentId,
      driverId: assignment.driver.driverId,
      vehicleId: assignment.vehicle.vehicleId,
      locationFreshness: "missing",
      location: null,
      pickupEta: null,
    };
    const current = await this.regulatoryRegistryService
      .getDriverTrackingStatus?.(assignment.driver.driverId)
      .catch(() => null);
    if (!current) return missing;
    const location = current.currentLocation;
    // Prefer the actual GPS observation time over server receive time, matching
    // the same -5s..60s window the dropoff route binding already enforces via
    // passengerDropoffObservationKey; a buffered-upload fix stays "fresh" by
    // receipt time alone but must not pass a live ETA to the passenger.
    const locationObservationAgeMs = location
      ? Date.now() - Date.parse(location.recordedAt)
      : NaN;
    const isLocationObservationCurrent =
      Number.isFinite(locationObservationAgeMs) &&
      locationObservationAgeMs >= -5_000 &&
      locationObservationAgeMs < 60_000;
    const passengerLocationFreshness =
      current.locationFreshness === "fresh" && !isLocationObservationCurrent
        ? "stale"
        : current.locationFreshness;
    const waitingForPickup = [
      "assigned",
      "driver_accepted",
      "enroute_pickup",
    ].includes(order.status);
    const pickup = assignment.routeFare?.pickup;
    const eta =
      waitingForPickup &&
      passengerLocationFreshness === "fresh" &&
      location &&
      pickup &&
      Number.isFinite(pickup.lat) &&
      Number.isFinite(pickup.lng)
        ? await this.regulatoryRegistryService
            .getDriverEta?.(assignment.driver.driverId, pickup.lat, pickup.lng)
            .catch(() => null)
        : null;
    const isOnTripOrder = order.status === "on_trip";
    const dropoffRoute = isOnTripOrder
      ? await this.resolvePassengerDropoffRoute(order, assignment, current)
      : null;
    // getDriverEta or resolvePassengerDropoffRoute above can each block long
    // enough (an authority storage lock or route provider call) for this same
    // GPS fix to age past the observation window between the freshness check
    // and this return; recheck the observation age after both awaits, not
    // just the pre-await classification.
    const finalLocationAgeMs = location
      ? Date.now() - Date.parse(location.recordedAt)
      : NaN;
    const isLocationObservationStillCurrent =
      Number.isFinite(finalLocationAgeMs) &&
      finalLocationAgeMs >= -5_000 &&
      finalLocationAgeMs < 60_000;
    const finalLocationFreshness =
      passengerLocationFreshness === "fresh" &&
      !isLocationObservationStillCurrent
        ? "stale"
        : passengerLocationFreshness;
    return {
      assignmentId: assignment.assignmentId,
      driverId: assignment.driver.driverId,
      vehicleId: assignment.vehicle.vehicleId,
      locationFreshness: finalLocationFreshness,
      location: location
        ? {
            lat: location.lat,
            lng: location.lng,
            accuracyM: location.accuracyM,
            recordedAt: location.recordedAt,
          }
        : null,
      pickupEta:
        eta && isLocationObservationStillCurrent
          ? { minutes: eta.etaMinutes, calculatedAt: eta.calculatedAt }
          : null,
      ...(isOnTripOrder
        ? {
            dropoffRoute: isLocationObservationStillCurrent
              ? dropoffRoute
              : null,
          }
        : {}),
    };
  }

  private passengerDropoffObservationKey(
    order: OwnedOrderRecord,
    assignment: PassengerDispatchDisclosureSnapshot,
    current: DriverTrackingStatus,
    task: DriverTaskRecord | null,
  ): string | null {
    const location = current.currentLocation;
    const finitePoint = (
      point: { lat?: number | null; lng?: number | null } | null | undefined,
    ) =>
      point &&
      typeof point.lat === "number" &&
      Number.isFinite(point.lat) &&
      Math.abs(point.lat) <= 90 &&
      typeof point.lng === "number" &&
      Number.isFinite(point.lng) &&
      Math.abs(point.lng) <= 180;
    const age = location ? Date.now() - Date.parse(location.recordedAt) : NaN;
    if (
      order.status !== "on_trip" ||
      assignment.orderId !== order.orderId ||
      assignment.supersededAt !== null ||
      current.driverId !== assignment.driver.driverId ||
      current.currentVehicleId !== assignment.vehicle.vehicleId ||
      current.locationFreshness !== "fresh" ||
      !location ||
      location.driverId !== assignment.driver.driverId ||
      !finitePoint(location) ||
      !finitePoint(order.dropoff) ||
      typeof location.accuracyM !== "number" ||
      !Number.isFinite(location.accuracyM) ||
      location.accuracyM < 0 ||
      location.accuracyM > 100 ||
      !isIso8601InstantWithTimezone(location.recordedAt) ||
      !Number.isFinite(age) ||
      age < -5_000 ||
      age >= 60_000 ||
      !task ||
      current.currentTaskId !== task.taskId ||
      task.status !== "on_trip" ||
      task.orderId !== order.orderId ||
      task.assignmentId !== assignment.assignmentId ||
      task.driverId !== assignment.driver.driverId ||
      task.vehicleId !== assignment.vehicle.vehicleId
    )
      return null;
    return JSON.stringify([
      order.orderId,
      assignment.assignmentId,
      assignment.assignmentVersion,
      task.taskId,
      task.driverId,
      task.vehicleId,
      location.recordedAt,
      location.lat,
      location.lng,
      order.dropoff.lat,
      order.dropoff.lng,
    ]);
  }

  private async resolvePassengerDropoffRoute(
    order: OwnedOrderRecord,
    assignment: PassengerDispatchDisclosureSnapshot,
    current: DriverTrackingStatus,
  ): Promise<PassengerRideDropoffRouteEstimate | null> {
    if (!this.passengerRouteGeoService || !current.currentTaskId) return null;
    try {
      const task = await this.findDriverTaskForRead(current.currentTaskId);
      const key = this.passengerDropoffObservationKey(
        order,
        assignment,
        current,
        task,
      );
      if (!key || !task || !current.currentLocation) return null;
      const now = Date.now();
      for (const [cachedKey, entry] of this.passengerDropoffRoutes) {
        if (entry.expiresAt <= now)
          this.passengerDropoffRoutes.delete(cachedKey);
      }
      let cached = this.passengerDropoffRoutes.get(key);
      if (!cached) {
        if (this.passengerDropoffProviderCalls >= 8) return null;
        if (this.passengerDropoffRoutes.size >= 128) {
          this.passengerDropoffRoutes.delete(
            this.passengerDropoffRoutes.keys().next().value!,
          );
        }
        const location = current.currentLocation;
        const origin = { lat: location.lat, lng: location.lng };
        const destination = {
          lat: order.dropoff.lat!,
          lng: order.dropoff.lng!,
        };
        // Keep copies: neither mutable GPS nor a newer assignment can relabel a response.
        const binding = {
          leg: "dropoff" as const,
          source: "geo_route" as const,
          assignmentId: assignment.assignmentId,
          assignmentVersion: assignment.assignmentVersion,
          taskId: task.taskId,
          origin,
          destination,
          locationRecordedAt: location.recordedAt,
        };
        this.passengerDropoffProviderCalls++;
        const provider = Promise.resolve()
          .then(() =>
            this.passengerRouteGeoService!.route({
              origin,
              destination,
              travelMode: "drive",
              locale: "zh-TW",
            }),
          )
          .then((route): PassengerRideDropoffRouteEstimate | null => {
            const generatedAge = Date.now() - Date.parse(route.generatedAt);
            if (
              typeof route.provider !== "string" ||
              !route.provider.trim() ||
              !isIso8601InstantWithTimezone(route.generatedAt) ||
              !Number.isFinite(route.distanceMeters) ||
              route.distanceMeters < 0 ||
              !Number.isFinite(route.durationSeconds) ||
              route.durationSeconds < 0 ||
              !Number.isFinite(generatedAge) ||
              generatedAge < -5_000 ||
              generatedAge >= 60_000
            )
              return null;
            return {
              ...binding,
              provider: route.provider,
              generatedAt: route.generatedAt,
              remainingDistanceMeters: route.distanceMeters,
              remainingDurationSeconds: route.durationSeconds,
            };
          })
          .catch(() => null)
          .finally(() => {
            this.passengerDropoffProviderCalls--;
          });
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<null>((resolve) => {
          timeout = setTimeout(() => resolve(null), 2_500);
        });
        const result = Promise.race([provider, deadline]).finally(() =>
          clearTimeout(timeout),
        );
        cached = { expiresAt: now + 30_000, result };
        this.passengerDropoffRoutes.set(key, cached);
      }
      const route = await cached.result;
      if (!route) return null;
      // Re-read durable authority after provider/cache await. A completed trip,
      // reassignment, or later GPS observation invalidates the old leg immediately.
      const latestOrder = await this.resolvePersistedOrder(order.orderId);
      const latestAssignment =
        await this.resolvePersistedPassengerAssignmentDisclosure(order.orderId);
      if (!latestAssignment) return null;
      const latestCurrent =
        await this.regulatoryRegistryService.getDriverTrackingStatus(
          assignment.driver.driverId,
        );
      const latestTask = latestCurrent.currentTaskId
        ? await this.findDriverTaskForRead(latestCurrent.currentTaskId)
        : null;
      return this.passengerDropoffObservationKey(
        latestOrder,
        latestAssignment,
        latestCurrent,
        latestTask,
      ) === key
        ? route
        : null;
    } catch {
      // A route is advisory; provider/read failure must not obscure the real ride.
      return null;
    }
  }

  assertTenantAccessScope(
    targetTenantId: string,
    identity?: BootstrapRequestIdentity | null,
  ) {
    if (!identity) {
      return;
    }
    if (!identity.actorId) {
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "AUTH_REQUIRED",
        "Authenticated tenant identity is required.",
      );
    }

    const isPlatformOrSystem =
      identity.realm === "platform" ||
      identity.realm === "system" ||
      identity.actorType === "platform_admin" ||
      identity.actorType === "system" ||
      identity.roleFamilies?.includes("platform");

    if (isPlatformOrSystem) {
      return;
    }

    if (!identity.tenantId || identity.tenantId !== targetTenantId) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "TENANT_SCOPE_MISMATCH",
        "Cross-tenant identity access is forbidden. Principal tenantId does not match target tenantId.",
        {
          targetTenantId,
          principalTenantId: identity.tenantId ?? null,
        },
      );
    }
  }

  private validateTenantBookingListQuery(rawQuery?: TenantBookingListQuery): {
    q: string | undefined;
    passenger: string | undefined;
    passengerId: string | undefined;
    bookingStatuses: string[] | undefined;
    fulfillmentStatuses: string[] | undefined;
    dateField: TenantBookingDateField;
    fromInstant: Date | undefined;
    toInstant: Date | undefined;
    page: number;
    pageSize: number;
    serviceBucket: string | undefined;
    subtype: string | undefined;
  } {
    const q = rawQuery?.q?.trim() || undefined;
    const passenger = rawQuery?.passenger?.trim() || undefined;
    const passengerId = rawQuery?.passengerId?.trim() || undefined;

    // Date field
    let dateField: TenantBookingDateField = "reservationStart";
    if (rawQuery?.dateField) {
      if (
        rawQuery.dateField !== "reservationStart" &&
        rawQuery.dateField !== "createdAt"
      ) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "INVALID_DATE_FIELD",
          "dateField must be 'reservationStart' or 'createdAt'.",
          { dateField: rawQuery.dateField },
        );
      }
      dateField = rawQuery.dateField;
    }

    // Date from & to validation: require explicit ISO8601 instant with timezone
    let fromInstant: Date | undefined;
    if (rawQuery?.dateFrom?.trim()) {
      const fromStr = rawQuery.dateFrom.trim();
      if (!isIso8601InstantWithTimezone(fromStr)) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "INVALID_DATE_BOUNDS",
          "dateFrom must be an explicit ISO8601 instant with timezone (e.g. 2026-09-10T00:00:00Z). Ambiguous or server-local timestamps are rejected.",
          { dateFrom: fromStr },
        );
      }
      fromInstant = new Date(fromStr);
    }

    let toInstant: Date | undefined;
    if (rawQuery?.dateTo?.trim()) {
      const toStr = rawQuery.dateTo.trim();
      if (!isIso8601InstantWithTimezone(toStr)) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "INVALID_DATE_BOUNDS",
          "dateTo must be an explicit ISO8601 instant with timezone (e.g. 2026-09-10T00:00:00Z). Ambiguous or server-local timestamps are rejected.",
          { dateTo: toStr },
        );
      }
      toInstant = new Date(toStr);
    }

    if (
      fromInstant &&
      toInstant &&
      fromInstant.getTime() >= toInstant.getTime()
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_DATE_RANGE",
        "dateFrom must be strictly before dateTo (start inclusive, end exclusive).",
        { dateFrom: rawQuery?.dateFrom, dateTo: rawQuery?.dateTo },
      );
    }

    // Status validation
    const bookingStatusSet = new Set<string>(BOOKING_STATUSES);
    const orderStatusSet = new Set<string>(OWNED_ORDER_STATUSES);

    let bookingStatuses: string[] | undefined;
    let fallbackOrderStatuses: string[] | undefined;
    const rawBookingStatus = rawQuery?.bookingStatus ?? rawQuery?.status;
    if (rawBookingStatus) {
      const rawList = (
        Array.isArray(rawBookingStatus)
          ? rawBookingStatus
          : String(rawBookingStatus).split(",")
      )
        .map((s) => String(s).trim())
        .filter(Boolean);

      const parsedBookingStatuses: string[] = [];
      const orderFallbacks: string[] = [];
      for (const s of rawList) {
        if (bookingStatusSet.has(s)) {
          parsedBookingStatuses.push(s);
        } else if (orderStatusSet.has(s)) {
          orderFallbacks.push(s);
        } else {
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "INVALID_STATUS",
            `Invalid status '${s}'. Must be a valid booking status (${Array.from(bookingStatusSet).join(", ")}) or order fulfillment status.`,
            { status: s },
          );
        }
      }
      if (parsedBookingStatuses.length > 0) {
        bookingStatuses = parsedBookingStatuses;
      }
      if (orderFallbacks.length > 0) {
        fallbackOrderStatuses = orderFallbacks;
      }
    }

    let fulfillmentStatuses: string[] | undefined;
    const rawFulfillmentStatus =
      rawQuery?.fulfillmentStatus ?? rawQuery?.orderStatus;
    if (rawFulfillmentStatus) {
      const rawList = (
        Array.isArray(rawFulfillmentStatus)
          ? rawFulfillmentStatus
          : String(rawFulfillmentStatus).split(",")
      )
        .map((s) => String(s).trim())
        .filter(Boolean);
      for (const s of rawList) {
        if (!orderStatusSet.has(s)) {
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "INVALID_STATUS",
            `Invalid fulfillment/order status '${s}'. Must be one of: ${Array.from(orderStatusSet).join(", ")}.`,
            { fulfillmentStatus: s },
          );
        }
      }
      fulfillmentStatuses = rawList;
    } else if (fallbackOrderStatuses) {
      fulfillmentStatuses = fallbackOrderStatuses;
    }

    // Pagination validation
    let page = 1;
    if (
      rawQuery?.page !== undefined &&
      rawQuery?.page !== null &&
      String(rawQuery.page).trim() !== ""
    ) {
      const pageNum = Number(rawQuery.page);
      if (!Number.isInteger(pageNum) || pageNum < 1) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "INVALID_PAGE",
          "page must be a positive integer >= 1.",
          { page: rawQuery.page },
        );
      }
      page = pageNum;
    }

    let pageSize = 20;
    if (
      rawQuery?.pageSize !== undefined &&
      rawQuery?.pageSize !== null &&
      String(rawQuery.pageSize).trim() !== ""
    ) {
      const sizeNum = Number(rawQuery.pageSize);
      if (!Number.isInteger(sizeNum) || sizeNum < 1 || sizeNum > 100) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "INVALID_PAGE_SIZE",
          "pageSize must be an integer between 1 and 100.",
          { pageSize: rawQuery.pageSize },
        );
      }
      pageSize = sizeNum;
    } else if (rawQuery === undefined) {
      pageSize = 0;
    }

    return {
      q,
      passenger,
      passengerId,
      bookingStatuses,
      fulfillmentStatuses,
      dateField,
      fromInstant,
      toInstant,
      page,
      pageSize,
      serviceBucket: rawQuery?.serviceBucket?.trim() || undefined,
      subtype: rawQuery?.subtype?.trim() || undefined,
    };
  }

  private partnerBookingListScope(
    identity: BootstrapRequestIdentity | null | undefined,
  ): PartnerBookingListScope {
    if (
      !identity ||
      identity.realm !== "partner" ||
      !["partner_api_key", "referral_passenger"].includes(identity.actorType) ||
      !identity.tenantId ||
      !identity.partnerEntrySlug
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PARTNER_SCOPE_MISMATCH",
        "A current partner entry identity is required to read partner bookings.",
      );
    }
    return {
      tenantId: identity.tenantId,
      partnerId: identity.partnerId || null,
      partnerProgramId: identity.partnerProgramId || null,
      partnerEntrySlug: identity.partnerEntrySlug,
      passengerId: (identity.drtsPassengerId ?? identity.actorId) || null,
      comparePassenger: identity.actorType === "referral_passenger",
    };
  }

  async listPartnerBookings(
    query: TenantBookingListQuery | undefined,
    identity: BootstrapRequestIdentity | null | undefined,
  ): Promise<TenantBookingsPageRecord> {
    const scope = this.partnerBookingListScope(identity);
    return this.listTenantBookings(scope.tenantId, query, identity);
  }

  listTenantBookings(
    tenantId: string,
    query?: TenantBookingListQuery,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<TenantBookingsPageRecord> & TenantBookingsPageRecord {
    this.assertNonBlank(tenantId, "tenantId");
    if (identity) {
      this.assertTenantAccessScope(tenantId, identity);
    }

    const validated = this.validateTenantBookingListQuery(query);
    const partnerScope =
      identity?.realm === "partner"
        ? this.partnerBookingListScope(identity)
        : undefined;

    if (this.ownedMobilityRepository?.isEnabled()) {
      const executeDb = async (): Promise<TenantBookingsPageRecord> => {
        const readQuery = {
          ...query,
          page: validated.page,
          pageSize: validated.pageSize > 0 ? validated.pageSize : 100,
        };
        const dbResult = partnerScope
          ? await this.ownedMobilityRepository!.queryTenantBookings(
              tenantId,
              readQuery,
              partnerScope,
            )
          : await this.ownedMobilityRepository!.queryTenantBookings(
              tenantId,
              readQuery,
            );
        if (partnerScope) {
          for (const order of dbResult.items) {
            this.assertPartnerOrderIdentity(identity, order);
          }
        }
        const effectivePageSize =
          validated.pageSize > 0
            ? validated.pageSize
            : Math.max(1, dbResult.total);
        const totalPages =
          dbResult.total > 0
            ? Math.ceil(dbResult.total / effectivePageSize)
            : 0;
        const items = dbResult.items.map((order) =>
          this.mapOrderToBooking(order),
        );
        return {
          items,
          pagination: {
            page: validated.page,
            pageSize: effectivePageSize,
            totalItems: dbResult.total,
            totalPages,
          },
          pageInfo: {
            page: validated.page,
            pageSize: effectivePageSize,
            totalItems: dbResult.total,
            totalPages,
          },
        };
      };

      const promise = executeDb();
      return promise as unknown as Promise<TenantBookingsPageRecord> &
        TenantBookingsPageRecord;
    }

    let filtered = this.orders.filter(
      (order) => order.bookingId && order.tenantId === tenantId,
    );
    if (partnerScope) {
      filtered = filtered.filter((order) => {
        try {
          this.assertPartnerOrderIdentity(identity, order);
          return true;
        } catch (error) {
          if (
            error instanceof ApiRequestError &&
            error.code === "PARTNER_SCOPE_MISMATCH"
          )
            return false;
          throw error;
        }
      });
    }

    if (validated.passengerId) {
      filtered = filtered.filter(
        (o) => o.passenger?.passengerId === validated.passengerId,
      );
    }

    const text = (validated.passenger ?? validated.q)?.toLowerCase();
    if (text) {
      filtered = filtered.filter((o) => {
        const p = o.passenger;
        return (
          Boolean(p?.name?.toLowerCase().includes(text)) ||
          Boolean(p?.phone?.toLowerCase().includes(text)) ||
          Boolean(p?.passengerId?.toLowerCase().includes(text)) ||
          Boolean(o.bookedBy?.email?.toLowerCase().includes(text)) ||
          Boolean(o.bookedBy?.name?.toLowerCase().includes(text)) ||
          Boolean(o.bookingId?.toLowerCase().includes(text)) ||
          Boolean(o.orderId?.toLowerCase().includes(text)) ||
          Boolean(o.costCenter?.toLowerCase().includes(text))
        );
      });
    }

    if (validated.bookingStatuses && validated.bookingStatuses.length > 0) {
      const bs = new Set(validated.bookingStatuses);
      filtered = filtered.filter((o) => {
        const status =
          o.status === "cancelled"
            ? "cancelled"
            : o.status === "completed"
              ? "completed"
              : "active";
        return bs.has(status);
      });
    }

    if (
      validated.fulfillmentStatuses &&
      validated.fulfillmentStatuses.length > 0
    ) {
      const fs = new Set(validated.fulfillmentStatuses);
      filtered = filtered.filter((o) => fs.has(o.status));
    }

    if (validated.subtype && validated.subtype !== "all") {
      filtered = filtered.filter(
        (o) => o.businessDispatchSubtype === validated.subtype,
      );
    }
    if (validated.serviceBucket && validated.serviceBucket !== "all") {
      filtered = filtered.filter(
        (o) => o.serviceBucket === validated.serviceBucket,
      );
    }

    if (validated.fromInstant || validated.toInstant) {
      filtered = filtered.filter((o) => {
        const dateStr =
          validated.dateField === "createdAt"
            ? o.createdAt
            : o.reservationWindowStart;
        if (!dateStr) {
          return false;
        }
        const t = new Date(dateStr).getTime();
        if (validated.fromInstant && t < validated.fromInstant.getTime()) {
          return false;
        }
        if (validated.toInstant && t >= validated.toInstant.getTime()) {
          return false;
        }
        return true;
      });
    }

    filtered.sort((a, b) => {
      const dateA =
        validated.dateField === "createdAt"
          ? a.createdAt
          : a.reservationWindowStart;
      const dateB =
        validated.dateField === "createdAt"
          ? b.createdAt
          : b.reservationWindowStart;
      const timeA = dateA ? new Date(dateA).getTime() : -Infinity;
      const timeB = dateB ? new Date(dateB).getTime() : -Infinity;
      if (timeA !== timeB) {
        return timeB - timeA;
      }
      return (a.bookingId ?? "").localeCompare(b.bookingId ?? "");
    });

    const totalItems = filtered.length;
    const effectivePageSize =
      validated.pageSize > 0 ? validated.pageSize : Math.max(1, totalItems);
    const totalPages =
      totalItems > 0 ? Math.ceil(totalItems / effectivePageSize) : 0;

    let pagedOrders: OwnedOrderRecord[] = [];
    const offset = (validated.page - 1) * effectivePageSize;
    if (offset < totalItems) {
      pagedOrders = filtered.slice(offset, offset + effectivePageSize);
    }

    const items = pagedOrders.map((order) => this.mapOrderToBooking(order));
    const result: TenantBookingsPageRecord = {
      items,
      pagination: {
        page: validated.page,
        pageSize: effectivePageSize,
        totalItems,
        totalPages,
      },
      pageInfo: {
        page: validated.page,
        pageSize: effectivePageSize,
        totalItems,
        totalPages,
      },
    };

    const promise = Promise.resolve(result);
    Object.assign(promise, result);
    return promise as unknown as Promise<TenantBookingsPageRecord> &
      TenantBookingsPageRecord;
  }

  getTenantBooking(
    tenantId: string,
    bookingId: string,
    identity?: BootstrapRequestIdentity | null,
  ) {
    this.assertNonBlank(tenantId, "tenantId");
    const order = this.requireBookingOrder(bookingId, tenantId);
    this.assertPartnerOrderIdentity(identity, order);
    return this.mapOrderToBooking(order);
  }

  async resolvePersistedTenantBooking(
    tenantId: string,
    bookingId: string,
    identity?: BootstrapRequestIdentity | null,
  ) {
    this.assertNonBlank(tenantId, "tenantId");
    let order = this.orders.find(
      (candidateOrder) =>
        candidateOrder.bookingId === bookingId &&
        candidateOrder.tenantId === tenantId,
    );
    if (this.ownedMobilityRepository?.isEnabled()) {
      const persistedOrder =
        (await this.ownedMobilityRepository.findOrderByBookingId(
          bookingId,
          tenantId,
        )) ?? undefined;
      order = this.resolveAuthoritativeOrder(order, persistedOrder);
    }
    if (order) {
      const resolvedOrderId = order.orderId;
      this.orders = [
        this.cloneOrder(order),
        ...this.orders.filter(
          (candidateOrder) => candidateOrder.orderId !== resolvedOrderId,
        ),
      ];
    }
    if (!order) {
      order = this.requireBookingOrder(bookingId, tenantId);
    }
    await this.assertPartnerOrderIdentityAsync(identity, order);
    return this.mapOrderToBooking(order);
  }

  /** Existing tenant:read route; provider input stays identifier-only. */
  async getTenantBookingDriverContact(
    tenantId: string,
    bookingId: string,
    identity: BootstrapRequestIdentity | null,
    requestId?: string,
  ): Promise<
    PassengerRideContactOption & {
      bookingId: string;
      orderId: string;
      assignmentId: string;
    }
  > {
    if (
      !identity?.actorId ||
      (identity.realm === "tenant" && identity.authMode !== "jwt_bearer")
    ) {
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "AUTH_REQUIRED",
        "Authenticated tenant identity is required.",
      );
    }
    this.assertTenantAccessScope(tenantId, identity);
    const initial = await this.resolveTenantDriverContactContext(
      tenantId,
      bookingId,
      identity,
    );
    let reason: PassengerContactUnavailableReason =
      "masked_call_provider_not_configured";
    let session: { contactUri: string; expiresAt: string } | null = null;
    if (this.tenantMaskedCallPort?.isAvailable()) {
      reason = "masked_call_provider_error";
      try {
        const issued = await this.tenantMaskedCallPort.createSession(
          {
            orderId: initial.order.orderId,
            assignmentId: initial.assignment.assignmentId,
            driverId: initial.assignment.driverId,
            passengerSubjectRef: `tenant:${tenantId}:${identity.actorId}`,
          },
          { requestId },
        );
        if (
          issued.contactUri?.trim() &&
          Date.parse(issued.expiresAt) > Date.now()
        ) {
          session = {
            contactUri: issued.contactUri,
            expiresAt: issued.expiresAt,
          };
        }
      } catch {
        // Provider payloads can contain the real driver leg. Do not log or
        // return them; preserve the existing explicit provider-error state.
      }
    }
    // A provider await can overlap a normal reassignment or trip completion.
    // Discard the obsolete leg; the port has no instant-revocation contract.
    const current = await this.resolveTenantDriverContactContext(
      tenantId,
      bookingId,
      identity,
    );
    if (
      current.order.orderId !== initial.order.orderId ||
      current.assignment.assignmentId !== initial.assignment.assignmentId ||
      current.assignment.driverId !== initial.assignment.driverId
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TENANT_DRIVER_CONTACT_NOT_AVAILABLE",
        "Driver assignment changed; refresh contact for the current booking.",
        { bookingId },
      );
    }
    const binding = {
      bookingId,
      orderId: current.order.orderId,
      assignmentId: current.assignment.assignmentId,
    };
    if (session)
      return {
        ...binding,
        mode: "masked_call",
        ...session,
        unavailableReason: null,
      };
    const supportUri = process.env.MULTI_TAXI_SUPPORT_TEL_URI?.trim() || null;
    return supportUri?.startsWith("tel:")
      ? {
          ...binding,
          mode: "support_fallback",
          contactUri: supportUri,
          expiresAt: null,
          unavailableReason: reason,
        }
      : {
          ...binding,
          mode: "unavailable",
          contactUri: null,
          expiresAt: null,
          unavailableReason: reason,
        };
  }

  private async resolveTenantDriverContactContext(
    tenantId: string,
    bookingId: string,
    identity: BootstrapRequestIdentity,
  ) {
    const booking = await this.resolvePersistedTenantBooking(
      tenantId,
      bookingId,
      identity,
    );
    // Generic enterprise assignments do not have multi_taxi_direct passenger
    // disclosure snapshots. Reuse the existing one-aggregate MVCC read instead.
    const context = this.ownedMobilityRepository?.isEnabled()
      ? await this.ownedMobilityRepository.loadOrderActionContext({
          orderId: booking.orderId,
        })
      : null;
    const order = this.ownedMobilityRepository?.isEnabled()
      ? context?.orders.find(
          (row) =>
            row.orderId === booking.orderId &&
            row.bookingId === bookingId &&
            row.tenantId === tenantId,
        )
      : this.requireBookingOrder(bookingId, tenantId);
    if (!order)
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "BOOKING_NOT_FOUND",
        "Booking was not found.",
      );
    const assignment = this.ownedMobilityRepository?.isEnabled()
      ? context?.dispatchAssignments.find(
          (row) =>
            row.orderId === order.orderId &&
            ["assigned", "accepted"].includes(row.status),
        )
      : this.findLatestActiveAssignment(order.orderId);
    if (!assignment || ["completed", "cancelled"].includes(order.status)) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TENANT_DRIVER_CONTACT_NOT_AVAILABLE",
        "Driver contact is not available for the current booking state.",
        { bookingId },
      );
    }
    return { order, assignment };
  }

  /**
   * SD §7.5: "不得以 updatedAt 從 DB 與記憶體挑較新者，因為記憶體可能是未持久化
   * 狀態" -- a persisted DB row is always authoritative over the in-memory
   * copy once persistence is enabled, because the in-memory copy may reflect
   * a mutation whose transaction never committed (it can carry a strictly
   * newer `updatedAt` than the last durable write). Only fall back to the
   * in-memory copy when the DB genuinely has no row yet.
   */
  private resolveAuthoritativeOrder(
    localOrder: OwnedOrderRecord | undefined,
    persistedOrder: OwnedOrderRecord | undefined,
  ) {
    return persistedOrder ?? localOrder;
  }

  /**
   * Replaces the in-memory projection for `orderId` with a row that is
   * already durably committed. Only ever called after a transaction commits
   * (SD §7.5: "commit 後再投影...不在交易中呼叫會先改共享 arrays...的舊建單方
   * 法") -- never before, and never on a failed/rolled-back attempt.
   */
  private applyAuthoritativeOrder(order: OwnedOrderRecord) {
    const resolvedOrderId = order.orderId;
    this.orders = [
      this.cloneOrder(order),
      ...this.orders.filter(
        (candidateOrder) => candidateOrder.orderId !== resolvedOrderId,
      ),
    ];
  }

  prepareQualifiedVoiceOrder(
    order: OwnedOrderRecord,
    snapshot: QualifiedVoiceBookingSnapshot,
  ): OwnedOrderRecord {
    return applyVoiceBookingQualification(order, snapshot);
  }

  /**
   * Creates a brand-new voice-linked order through the shared PoolClient
   * UoW (SD §7.1/§7.5). Fails closed when durable storage is not
   * configured -- a voice mutation with no DB must be rejected, not
   * silently accepted into memory only, unlike the legacy
   * `persistChanges`/`persistChangesRequired` fallback used by non-voice
   * writers. A collision on `order_id`, or on the partial unique
   * `voice_intent_id`/`call_id` indexes (V0088), surfaces as
   * `VOICE_ORDER_DUPLICATE_LINK` so the caller can replay/look up the
   * existing order instead of creating a second one for the same intent.
   */
  /**
   * `executor` lets this run as a `SAVEPOINT` on an outer transaction the
   * caller already opened (SD §7.5/VOICE-R03-CONFIRM-TX-DISPATCH-20261210:
   * voice confirmation commits the order, intent bind, resource link, and
   * command receipt together) instead of opening a second DB connection
   * that would wait on the outer connection's locks.
   */
  async createVoiceOrder(
    order: OwnedOrderRecord,
    context: string,
    executor?: undefined,
  ): Promise<OwnedOrderRecord>;
  async createVoiceOrder(
    order: OwnedOrderRecord,
    context: string,
    executor: OwnedMobilityQueryExecutor,
  ): Promise<DeferredVoiceOrderProjection>;
  async createVoiceOrder(
    order: OwnedOrderRecord,
    context: string,
    executor: OwnedMobilityQueryExecutor | undefined,
  ): Promise<OwnedOrderRecord | DeferredVoiceOrderProjection>;
  async createVoiceOrder(
    order: OwnedOrderRecord,
    context: string,
    executor?: OwnedMobilityQueryExecutor,
  ): Promise<OwnedOrderRecord | DeferredVoiceOrderProjection> {
    if (order.bookingQualification) {
      if (!order.bookingRequirements)
        throw new ApiRequestError(
          409,
          "BOOKING_REQUIREMENTS_INVALID",
          "A qualified voice order requires booking requirements.",
        );
      order = applyVoiceBookingQualification(order, {
        bookingQualification: order.bookingQualification,
        bookingRequirements: order.bookingRequirements,
      });
    }
    const repository = this.requireVoiceCapableRepository(context);
    const aggregateVersion = await repository
      .withTransaction(
        (client) => repository.insertVoiceOrder(client, order),
        executor,
      )
      .catch((error) => {
        if (error instanceof OwnedOrderDuplicateVoiceLinkError) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "VOICE_ORDER_DUPLICATE_LINK",
            error.message,
            { orderId: order.orderId },
          );
        }
        // insertVoiceOrder's `ON CONFLICT (order_id) DO NOTHING` returns no
        // row -- not a real version mismatch -- when `order_id` itself
        // already exists, surfacing as OwnedOrderVersionConflictError with
        // expectedVersion 0. That is the same "another writer already
        // handled this exact intent/call" case the docstring above promises
        // VOICE_ORDER_DUPLICATE_LINK for; a retried create must not surface
        // as an unmapped 500.
        if (
          error instanceof OwnedOrderVersionConflictError &&
          error.expectedVersion === 0
        ) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "VOICE_ORDER_DUPLICATE_LINK",
            error.message,
            { orderId: order.orderId },
          );
        }
        throw error;
      });
    const committed: OwnedOrderRecord = { ...order, aggregateVersion };
    // Releasing a nested SAVEPOINT does not commit the caller's transaction.
    // Hand its projection back to the confirmation's post-COMMIT finalize.
    if (executor) {
      return {
        order: this.cloneOrder(committed),
        finalize: async () => this.applyAuthoritativeOrder(committed),
      };
    }
    this.applyAuthoritativeOrder(committed);
    return this.cloneOrder(committed);
  }

  /**
   * Pure-prepare + CAS transaction for mutating an existing voice-linked
   * order (SD §7.1/§7.5). `prepare` receives the DB-authoritative current
   * order and version, locked `FOR UPDATE` for the lifetime of the
   * transaction, and must be pure: it only computes and returns the next
   * order (and an arbitrary `result`), never mutating `this.orders`,
   * `this.dispatchTraceLogs`, an event emitter, or the audit sink.
   *
   * Standalone writes publish after their own COMMIT. With an outer executor,
   * this method only releases a SAVEPOINT and returns the committed-version
   * order, result and a finalize callback for the caller's post-COMMIT work. A
   * transaction that fails for any reason (stale `aggregateVersion`, a
   * rejected precondition thrown by `prepare`, a dropped DB connection)
   * leaves the in-memory cache, every event, and the audit sink exactly as
   * they were: nothing here mutates shared state ahead of commit.
   *
   * Fails closed when durable storage is not configured, and translates a
   * version conflict into `409 VOICE_ORDER_VERSION_CONFLICT` so two
   * instances racing on the same stale snapshot cannot both "win".
   */
  async commitVoiceOrderMutation<TResult>(
    orderId: string,
    context: string,
    prepare: VoiceOrderMutationPreparer<TResult>,
    executor?: undefined,
  ): Promise<TResult>;
  async commitVoiceOrderMutation<TResult>(
    orderId: string,
    context: string,
    prepare: VoiceOrderMutationPreparer<TResult>,
    executor: OwnedMobilityQueryExecutor,
  ): Promise<DeferredVoiceOrderProjection & { result: TResult }>;
  async commitVoiceOrderMutation<TResult>(
    orderId: string,
    context: string,
    prepare: VoiceOrderMutationPreparer<TResult>,
    executor: OwnedMobilityQueryExecutor | undefined,
  ): Promise<TResult | (DeferredVoiceOrderProjection & { result: TResult })>;
  async commitVoiceOrderMutation<TResult>(
    orderId: string,
    context: string,
    prepare: VoiceOrderMutationPreparer<TResult>,
    executor?: OwnedMobilityQueryExecutor,
  ): Promise<TResult | (DeferredVoiceOrderProjection & { result: TResult })> {
    const repository = this.requireVoiceCapableRepository(context);
    const { order, result } = await repository
      .withTransaction(async (client) => {
        const current = await repository.findOrderForUpdate(client, orderId);
        if (!current) {
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "OWNED_ORDER_NOT_FOUND",
            `Order ${orderId} was not found.`,
            { orderId, context },
          );
        }
        const prepared = prepare(current.order, current.aggregateVersion);
        const aggregateVersion = await repository.updateOrderWithCas(
          client,
          prepared.order,
          current.aggregateVersion,
        );
        return {
          ...prepared,
          order: { ...prepared.order, aggregateVersion },
        };
      }, executor)
      .catch((error) => {
        if (error instanceof OwnedOrderVersionConflictError) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "VOICE_ORDER_VERSION_CONFLICT",
            error.message,
            { orderId, context },
          );
        }
        throw error;
      });
    if (executor) {
      return {
        order: this.cloneOrder(order),
        result,
        finalize: async () => this.applyAuthoritativeOrder(order),
      };
    }
    this.applyAuthoritativeOrder(order);
    return result;
  }

  /**
   * Recovery lookup for `VOICE_ORDER_DUPLICATE_LINK` (see
   * `createVoiceOrder`): finds the order that already holds this
   * `voiceIntentId`/`callId` so a retried voice confirmation can bind to it
   * instead of failing permanently.
   */
  async findOrderByVoiceIntentOrCallId(
    voiceIntentId: string | null,
    callId: string | null,
    executor?: OwnedMobilityQueryExecutor,
  ): Promise<OwnedOrderRecord | null> {
    if (!this.ownedMobilityRepository?.isEnabled()) return null;
    const order =
      await this.ownedMobilityRepository.findOrderByVoiceIntentOrCallId(
        voiceIntentId,
        callId,
        executor,
      );
    return order ? this.cloneOrder(order) : null;
  }

  private requireVoiceCapableRepository(context: string) {
    if (!this.ownedMobilityRepository?.isEnabled()) {
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "OWNED_MOBILITY_DB_REQUIRED",
        `Voice order mutation "${context}" requires durable storage; DATABASE_URL is not configured.`,
        { context },
      );
    }
    return this.ownedMobilityRepository;
  }

  async approveTenantBookingApprovalRequest(
    tenantId: string,
    approvalRequestId: string,
    actorUserId: string,
    actorRoleCode: string | null,
    command: ApproveTenantBookingApprovalRequestCommand,
    requestId?: string,
  ) {
    return this.executeTenantBookingApprovalCommand(
      "approve",
      tenantId,
      approvalRequestId,
      actorUserId,
      actorRoleCode,
      command,
      requestId,
    );
  }

  async rejectTenantBookingApprovalRequest(
    tenantId: string,
    approvalRequestId: string,
    actorUserId: string,
    actorRoleCode: string | null,
    command: RejectTenantBookingApprovalRequestCommand,
    requestId?: string,
  ) {
    return this.executeTenantBookingApprovalCommand(
      "reject",
      tenantId,
      approvalRequestId,
      actorUserId,
      actorRoleCode,
      command,
      requestId,
    );
  }

  async escalateTenantBookingApprovalRequest(
    tenantId: string,
    approvalRequestId: string,
    actorUserId: string,
    actorRoleCode: string | null,
    command: EscalateTenantBookingApprovalRequestCommand,
    requestId?: string,
  ) {
    return this.executeTenantBookingApprovalCommand(
      "escalate",
      tenantId,
      approvalRequestId,
      actorUserId,
      actorRoleCode,
      command,
      requestId,
    );
  }

  private async executeTenantBookingApprovalCommand(
    action: "approve" | "reject" | "escalate",
    tenantId: string,
    approvalRequestId: string,
    actorUserId: string,
    actorRoleCode: string | null,
    command:
      | ApproveTenantBookingApprovalRequestCommand
      | RejectTenantBookingApprovalRequestCommand
      | EscalateTenantBookingApprovalRequestCommand,
    requestId?: string,
  ) {
    const tenant = this.tenantPartnerService;
    if (!tenant)
      throw new ApiRequestError(
        HttpStatus.NOT_IMPLEMENTED,
        "APPROVAL_WORKFLOW_NOT_AVAILABLE",
        "Tenant approval workflow is not available.",
      );
    const anchor = await tenant.resolveApprovalRequestForCommand(
      tenantId,
      approvalRequestId,
    );
    return this.executeBookingApprovalCommand(
      anchor,
      async (workflow) => {
        const input = {
          tenantId,
          approvalRequestId,
          actorUserId,
          actorRoleCode,
          ...(requestId ? { requestId } : {}),
        };
        return action === "approve"
          ? tenant.approveApprovalRequest(
              {
                ...input,
                command: command as ApproveTenantBookingApprovalRequestCommand,
              },
              workflow,
            )
          : action === "reject"
            ? tenant.rejectApprovalRequest(
                {
                  ...input,
                  command: command as RejectTenantBookingApprovalRequestCommand,
                },
                workflow,
              )
            : tenant.escalateApprovalRequest(
                {
                  ...input,
                  command:
                    command as EscalateTenantBookingApprovalRequestCommand,
                },
                workflow,
              );
      },
      requestId,
    );
  }

  async executeOpsBookingApprovalCommand(
    action: "approve" | "reject" | "escalate",
    approvalRequestId: string,
    command:
      | ApproveTenantBookingApprovalRequestCommand
      | RejectTenantBookingApprovalRequestCommand
      | EscalateTenantBookingApprovalRequestCommand,
    identity: IdentityContext | null,
    requestId?: string,
  ) {
    const tenant = this.tenantPartnerService;
    if (!tenant)
      throw new ApiRequestError(
        HttpStatus.NOT_IMPLEMENTED,
        "APPROVAL_WORKFLOW_NOT_AVAILABLE",
        "Tenant approval workflow is not available.",
      );
    // Preserve the existing Ops actor authority before cross-tenant discovery.
    const anchor = await tenant.resolveOpsApprovalRequestForCommand(
      approvalRequestId,
      identity,
    );
    return this.executeBookingApprovalCommand(
      anchor,
      async (workflow) =>
        action === "approve"
          ? tenant.approveOpsApprovalRequest(
              approvalRequestId,
              command as ApproveTenantBookingApprovalRequestCommand,
              identity,
              requestId,
              workflow,
            )
          : action === "reject"
            ? tenant.rejectOpsApprovalRequest(
                approvalRequestId,
                command as RejectTenantBookingApprovalRequestCommand,
                identity,
                requestId,
                workflow,
              )
            : tenant.escalateOpsApprovalRequest(
                approvalRequestId,
                command as EscalateTenantBookingApprovalRequestCommand,
                identity,
                requestId,
                workflow,
              ),
      requestId,
    );
  }

  private async executeBookingApprovalCommand<
    T extends TenantBookingApprovalRequestRecord,
  >(
    anchor: TenantBookingApprovalRequestRecord,
    decide: (workflow: TenantApprovalCommandContext) => Promise<T>,
    requestId?: string,
  ) {
    const tenant = this.tenantPartnerService!;
    const { tenantId, approvalRequestId } = anchor;
    const afterCommit: Array<() => void | Promise<void>> = [];
    const repository = this.ownedMobilityRepository;
    const apply = async (
      order: OwnedOrderRecord,
      tx: OwnedMobilityQueryExecutor | null,
    ) => {
      if (order.tenantId !== tenantId || order.bookingId !== anchor.bookingId)
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "BOOKING_NOT_FOUND",
          "Booking was not found.",
        );
      if (order.status === "cancelled" || order.status === "completed")
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "ORDER_NOT_MODIFIABLE",
          "The order can no longer be modified.",
          { orderId: order.orderId },
        );
      const current = await tenant.resolveApprovalRequestForCommand(
        tenantId,
        approvalRequestId,
        tx ?? undefined,
      );
      if (
        current.orderId !== order.orderId ||
        current.bookingId !== order.bookingId
      )
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "APPROVAL_ORDER_MISMATCH",
          "Approval request no longer belongs to this booking.",
        );
      const workflow = { tx, afterCommit, request: current };
      const request = await decide(workflow);
      const prepared = await this.applyApprovalRequestResolutionToOrder(
        request,
        order,
        tx,
      );
      return { request, ...prepared };
    };
    const project = async (committed: Awaited<ReturnType<typeof apply>>) => {
      this.applyAuthoritativeOrder(committed.order);
      if (committed.quotaRelease)
        tenant.applyCommittedQuotaRelease(committed.quotaRelease);
      this.recordBookingApprovalStateChanged(
        committed.order,
        committed.previousApprovalState,
        requestId,
      );
      for (const effect of afterCommit) await effect();
      return committed.request;
    };
    if (repository?.isEnabled()) {
      await Promise.all([...this.pendingWorkflowWrites]);
      const committed = await repository.withTransaction(async (tx) => {
        const locked = await repository.findOrderForUpdate(tx, anchor.orderId);
        if (!locked)
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "BOOKING_NOT_FOUND",
            "Booking was not found.",
          );
        return apply(this.cloneOrder(locked.order), tx);
      });
      return project(committed);
    }
    return tenant.runInMemoryApprovalCommand(approvalRequestId, async () =>
      project(
        await apply(
          this.cloneOrder(this.requireBookingOrder(anchor.bookingId, tenantId)),
          null,
        ),
      ),
    );
  }

  async acknowledgePassengerDisclosure(
    tenantId: string,
    bookingId: string,
    command: RecordPassengerAcknowledgementCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    options?: {
      order?: OwnedOrderRecord;
      tx?: OwnedMobilityQueryExecutor | null;
      refreshDisclosure?: boolean;
    },
  ) {
    this.assertNonBlank(tenantId, "tenantId");
    const order =
      options?.order ?? this.requireBookingOrder(bookingId, tenantId);
    const shouldRefreshDisclosure = options?.refreshDisclosure !== false;
    if (shouldRefreshDisclosure) {
      await this.refreshPassengerDisclosureSnapshot(order, true, {
        channel: this.resolvePassengerDisclosureChannel(order, identity),
      });
    }

    if (!order.passengerDisclosure) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "PASSENGER_DISCLOSURE_POLICY_NOT_CONFIGURED",
        "Passenger disclosure is not configured for this booking.",
        { bookingId, orderId: order.orderId },
      );
    }

    const record =
      await this.sandboxDispatchGateService?.recordPassengerAcknowledgement({
        bookingId,
        orderId: order.orderId,
        disclosure: order.passengerDisclosure,
        command,
        actor: this.resolvePassengerDisclosureAcknowledgementActor(identity),
        ...(options?.tx ? { executor: options.tx } : {}),
      });
    if (!record) {
      throw new ApiRequestError(
        HttpStatus.NOT_IMPLEMENTED,
        "PASSENGER_DISCLOSURE_SERVICE_UNAVAILABLE",
        "Passenger disclosure acknowledgement service is unavailable.",
        { bookingId, orderId: order.orderId },
      );
    }

    order.passengerDisclosure = {
      ...order.passengerDisclosure,
      acknowledgedAt: record.acknowledgedAt,
      acknowledgementRecordId: record.acknowledgementId,
    };
    order.updatedAt = new Date().toISOString();
    const traceLog = this.appendTrace(
      order.orderId,
      "booking.passenger_disclosure_acknowledged",
      {
        bookingId,
        policyId: order.passengerDisclosure.policyId,
        messageCode: order.passengerDisclosure.messageCode,
        acknowledgementRecordId: record.acknowledgementId,
        actorType:
          record.actorType === "passenger"
            ? "referral_passenger"
            : record.actorType,
        actorRef: record.actorRef,
      },
    );
    if (options?.tx && this.ownedMobilityRepository?.isEnabled()) {
      await this.ownedMobilityRepository.persistOrderWorkflow(options.tx, {
        orders: [this.cloneOrder(order)],
        dispatchTraceLogs: [this.cloneTraceLog(traceLog)],
      });
    } else {
      this.persistChanges(
        {
          orders: [order],
          dispatchTraceLogs: [traceLog],
        },
        "acknowledge_passenger_disclosure",
      );
    }
    const auditActorType: AuditLogRecord["actorType"] =
      record.actorType === "passenger"
        ? "referral_passenger"
        : record.actorType;
    this.recordAudit(
      {
        actorId: record.actorRef,
        actorType: auditActorType,
        tenantId: order.tenantId,
        moduleName: "order",
        actionName: "acknowledge_passenger_disclosure",
        resourceType: "booking",
        resourceId: bookingId,
        newValuesSummary: {
          orderId: order.orderId,
          policyId: order.passengerDisclosure.policyId,
          messageCode: order.passengerDisclosure.messageCode,
          acknowledgementRecordId: record.acknowledgementId,
        },
      },
      requestId,
    );
    return this.mapOrderToBooking(order);
  }

  updateTenantBooking(
    tenantId: string,
    bookingId: string,
    command: UpdateTenantBookingCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ) {
    if (!this.ownedMobilityRepository?.isEnabled()) {
      const order = this.orders.find(
        (candidate) =>
          candidate.bookingId === bookingId && candidate.tenantId === tenantId,
      );
      const task = order
        ? this.driverTasks.find(
            (candidate) =>
              candidate.orderId === order.orderId &&
              this.dispatchAssignments.some(
                (assignment) =>
                  assignment.assignmentId === candidate.assignmentId &&
                  this.isReconciledAssignmentTask(assignment, candidate),
              ),
          )
        : undefined;
      if (order && task && this.isTravelRouteEdit(order, command)) {
        return this.serializeWaypointCommand(task.taskId, () =>
          this.applyTenantBookingUpdate(
            tenantId,
            bookingId,
            command,
            identity,
            requestId,
          ),
        );
      }
    }
    return this.applyTenantBookingUpdate(
      tenantId,
      bookingId,
      command,
      identity,
      requestId,
    );
  }

  private applyTenantBookingUpdate(
    tenantId: string,
    bookingId: string,
    command: UpdateTenantBookingCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ) {
    this.assertNonBlank(tenantId, "tenantId");
    this.assertTenantChannelCannotSetQuotedFare(command, identity);
    const repository = this.ownedMobilityRepository;
    const afterCommit: Array<() => void | Promise<void>> = [];
    const project = (prepared: {
      order: OwnedOrderRecord;
      traceLog: DispatchTraceLogRecord;
      previousApprovalState: TenantBookingApprovalState;
      task?: DriverTaskRecord | null;
    }) => {
      this.applyAuthoritativeOrder(prepared.order);
      if (prepared.task) {
        this.driverTasks = [
          this.cloneTask(prepared.task, prepared.order),
          ...this.driverTasks.filter(
            (task) => task.taskId !== prepared.task!.taskId,
          ),
        ];
      }
      this.dispatchTraceLogs = [prepared.traceLog, ...this.dispatchTraceLogs];
      this.recordAudit(
        {
          actorId: null,
          actorType: "tenant_admin",
          tenantId,
          moduleName: "order",
          actionName: "update_booking",
          resourceType: "booking",
          resourceId: bookingId,
          newValuesSummary: {
            orderId: prepared.order.orderId,
            status: prepared.order.status,
            businessDispatchSubtype: prepared.order.businessDispatchSubtype,
            approvalState: prepared.order.approvalState,
            approvalRequestIds: prepared.order.approvalRequestIds,
          },
        },
        requestId,
      );
      this.recordBookingApprovalStateChanged(
        prepared.order,
        prepared.previousApprovalState,
        requestId,
      );
      const booking = this.mapOrderToBooking(prepared.order);
      return prepared.task
        ? this.afterMaybePromise(
            this.ownedMobilityTaskEventsService.publishTaskUpdated(
              prepared.task,
              prepared.order,
              requestId,
            ),
            () => booking,
          )
        : booking;
    };
    if (repository?.isEnabled()) {
      return (async () => {
        await Promise.all([...this.pendingWorkflowWrites]);
        const anchor = await repository.findOrderByBookingId(
          bookingId,
          tenantId,
        );
        if (!anchor)
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "BOOKING_NOT_FOUND",
            "Booking was not found.",
            { bookingId },
          );
        const prepared = await repository.withTransaction(async (tx) => {
          // Route edits share the driver command lock order: assignment -> task -> job -> order.
          const routeBundle = this.isTravelRouteEdit(anchor, command)
            ? await repository.loadOrderCancellationForUpdate(
                tx,
                anchor.orderId,
              )
            : null;
          const locked = routeBundle
            ? {
                order: routeBundle.order,
                aggregateVersion:
                  routeBundle.aggregateVersion ??
                  routeBundle.order.aggregateVersion ??
                  1,
              }
            : await repository.findOrderForUpdate(tx, anchor.orderId);
          if (
            !locked ||
            locked.order.tenantId !== tenantId ||
            locked.order.bookingId !== bookingId
          ) {
            throw new ApiRequestError(
              HttpStatus.NOT_FOUND,
              "BOOKING_NOT_FOUND",
              "Booking was not found.",
              { bookingId },
            );
          }
          // Refresh only this already committed row, never an attempted update.
          this.applyAuthoritativeOrder(locked.order);
          const directory =
            this.hasTenantMasterReferences(command) &&
            this.tenantPartnerService?.isPersistenceEnabled()
              ? await this.tenantPartnerService.readTenantMasterDirectory(
                  tenantId,
                )
              : undefined;
          const result = await this.prepareTenantBookingUpdate(
            this.cloneOrder(locked.order),
            command,
            requestId,
            tx,
            afterCommit,
            directory,
          );
          if (
            routeBundle?.task &&
            (!routeBundle.assignment ||
              !this.isReconciledAssignmentTask(
                routeBundle.assignment,
                routeBundle.task,
              ))
          ) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
              "Booking route assignment task requires reconciliation.",
            );
          }
          const task = routeBundle?.task
            ? this.prepareAssignedTravelRouteUpdate(
                routeBundle.task,
                locked.order,
                result.order,
              )
            : null;
          result.order.aggregateVersion = await repository.updateOrderWithCas(
            tx,
            result.order,
            locked.aggregateVersion,
          );
          await repository.persistOrderWorkflow(tx, {
            dispatchTraceLogs: [result.traceLog],
            ...(task ? { driverTasks: [task] } : {}),
          });
          return { ...result, task };
        });
        // No shared order/trace/governance projection or success audit before COMMIT.
        const result = await project(prepared);
        for (const effect of afterCommit) await effect();
        return result;
      })();
    }
    const snapshot = this.captureTenantGovernanceSnapshot();
    const prepared = this.withRollback(
      () =>
        this.prepareTenantBookingUpdate(
          this.cloneOrder(this.requireBookingOrder(bookingId, tenantId)),
          command,
          requestId,
          null,
          afterCommit,
        ),
      () => this.restoreTenantGovernanceSnapshot(snapshot),
    );
    return this.afterMaybePromise(prepared, (committed) => {
      const order = this.requireBookingOrder(bookingId, tenantId);
      const activeTask = this.driverTasks.find(
        (task) =>
          task.orderId === order.orderId &&
          this.dispatchAssignments.some(
            (assignment) =>
              assignment.assignmentId === task.assignmentId &&
              this.isReconciledAssignmentTask(assignment, task),
          ),
      );
      const task =
        activeTask && this.isTravelRouteEdit(order, command)
          ? this.prepareAssignedTravelRouteUpdate(
              activeTask,
              order,
              committed.order,
            )
          : null;
      return this.afterMaybePromise(
        project({ ...committed, task }),
        (result) => {
          if (afterCommit.length === 0) return result;
          return (async () => {
            for (const effect of afterCommit) await effect();
            return result;
          })();
        },
      );
    });
  }

  private prepareTenantBookingUpdate(
    order: OwnedOrderRecord,
    command: UpdateTenantBookingCommand,
    requestId: string | undefined,
    tx: OwnedMobilityQueryExecutor | null,
    afterCommit: Array<() => void | Promise<void>>,
    directory?: TenantMasterDirectoryContext,
  ) {
    const tenantId = order.tenantId!;
    const bookingId = order.bookingId!;
    this.assertBookingModifiable(order);
    const originalOrder = this.cloneOrder(order);
    const previousApprovalState = order.approvalState;
    if (
      command.reservationWindowStart !== undefined &&
      command.reservationWindowStart !== order.reservationWindowStart
    ) {
      this.assertBookingLeadTime(command.reservationWindowStart);
    }
    const previousApprovalSnapshot =
      this.buildTenantBookingApprovalInputSnapshot(order);

    const businessDispatchSubtype =
      command.businessDispatchSubtype ?? order.businessDispatchSubtype;
    if (!businessDispatchSubtype) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "BOOKING_NOT_FOUND",
        "Booking was not found.",
        {
          bookingId,
        },
      );
    }

    if (
      order.partnerEntrySlug &&
      command.businessDispatchSubtype &&
      command.businessDispatchSubtype !== order.businessDispatchSubtype
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "PARTNER_BOOKING_SUBTYPE_IMMUTABLE",
        "Partner-originated bookings cannot change business dispatch subtype after creation.",
        {
          bookingId,
          partnerEntrySlug: order.partnerEntrySlug,
        },
      );
    }

    this.requireActiveBookingServiceProduct(businessDispatchSubtype);

    if (command.pickupAddressId !== undefined || command.pickup) {
      const nextPickupAddressId =
        command.pickupAddressId !== undefined
          ? command.pickupAddressId
          : command.pickup
            ? null
            : (order.pickup.addressId ?? null);
      order.pickup = this.resolveTenantAddressPayload(
        tenantId,
        nextPickupAddressId,
        command.pickup ?? order.pickup,
        "pickup",
        directory,
      );
    }
    if (command.dropoffAddressId !== undefined || command.dropoff) {
      const nextDropoffAddressId =
        command.dropoffAddressId !== undefined
          ? command.dropoffAddressId
          : command.dropoff
            ? null
            : (order.dropoff.addressId ?? null);
      order.dropoff = this.resolveTenantAddressPayload(
        tenantId,
        nextDropoffAddressId,
        command.dropoff ?? order.dropoff,
        "dropoff",
        directory,
      );
    }
    if (command.passengerId !== undefined || command.passenger) {
      const nextPassengerId =
        command.passengerId !== undefined
          ? command.passengerId
          : command.passenger
            ? null
            : (order.passenger.passengerId ?? null);
      order.passenger = this.resolveTenantPassengerProfile(
        tenantId,
        nextPassengerId,
        command.passenger ?? order.passenger,
        directory,
      );
    }

    order.businessDispatchSubtype = businessDispatchSubtype;
    if (businessDispatchSubtype !== originalOrder.businessDispatchSubtype) {
      order.serviceProductCode = businessDispatchSubtype;
    }
    order.reservationWindowStart =
      command.reservationWindowStart ?? order.reservationWindowStart;
    order.reservationWindowEnd =
      command.reservationWindowEnd ?? order.reservationWindowEnd;
    order.bookedBy =
      command.bookedBy === undefined
        ? order.bookedBy
        : command.bookedBy
          ? { ...command.bookedBy }
          : null;
    order.onsiteContact =
      command.onsiteContact === undefined
        ? order.onsiteContact
        : command.onsiteContact
          ? { ...command.onsiteContact }
          : null;
    order.costCenter =
      command.costCenter === undefined
        ? order.costCenter
        : this.resolveTenantBookingCostCenter(
            tenantId,
            command.costCenter,
            directory,
          );
    order.vehiclePreference =
      command.vehiclePreference === undefined
        ? order.vehiclePreference
        : this.normalizeNullableText(command.vehiclePreference);
    order.benefitReference =
      command.benefitReference === undefined
        ? order.benefitReference
        : this.normalizeNullableText(command.benefitReference);
    order.direction =
      command.direction === undefined ? order.direction : command.direction;
    order.flightNo =
      command.flightNo === undefined
        ? order.flightNo
        : this.normalizeNullableText(command.flightNo);
    order.terminal =
      command.terminal === undefined
        ? order.terminal
        : this.normalizeNullableText(command.terminal);
    order.luggageCount =
      command.luggageCount === undefined
        ? order.luggageCount
        : command.luggageCount;
    order.notes =
      command.notes === undefined
        ? order.notes
        : this.normalizeNullableText(command.notes);
    order.proofRequirements = {
      minPhotoCount:
        command.minPhotoCount ?? order.proofRequirements.minPhotoCount,
      signoffRequired:
        command.signoffRequired ?? order.proofRequirements.signoffRequired,
      expenseProofRequired:
        command.expenseProofRequired ??
        order.proofRequirements.expenseProofRequired,
    };

    if (order.reservationWindowStart) {
      const bookingWindow = this.computeBookingWindows(
        businessDispatchSubtype,
        order.reservationWindowStart,
      );
      order.modifiableUntil = bookingWindow.modifiableUntil;
      order.cancelableUntil = bookingWindow.cancelableUntil;
    }

    // Compare resolved, normalized values, not the presence of resent fields.
    const routeStop = (stop: AddressPayload) => [
      stop.address.trim(),
      stop.addressId ?? null,
      stop.lat ?? null,
      stop.lng ?? null,
      stop.placeId ?? null,
    ];
    const routeChanged =
      order.businessDispatchSubtype !== originalOrder.businessDispatchSubtype ||
      order.direction !== originalOrder.direction ||
      JSON.stringify(routeStop(order.pickup)) !==
        JSON.stringify(routeStop(originalOrder.pickup)) ||
      JSON.stringify(routeStop(order.dropoff)) !==
        JSON.stringify(routeStop(originalOrder.dropoff));
    this.assertBookingRules(
      businessDispatchSubtype,
      order.direction,
      order.flightNo,
      routeChanged,
    );
    if (routeChanged) {
      const previousSnapshot = order.spatialAudit
        ? this.cloneSpatialAuditSnapshot(order.spatialAudit)
        : null;
      order.spatialAudit = null;
      order.complianceFlags = order.complianceFlags.filter(
        (flag) =>
          ![
            "service_area_legacy_text_manual_review",
            "service_area_manual_review",
            "service_area_serviceable",
          ].includes(flag),
      );
      const spatialContext = this.resolveBookingSpatialAuditContext(order);
      this.applyServiceAreaCreationPolicy(order, spatialContext, requestId, {
        reason: "booking_update",
        previousSnapshot,
        deferAudit: true,
      });
      if (order.spatialAudit)
        afterCommit.push(async () => {
          await this.recordSpatialAuditSnapshot(
            order,
            spatialContext,
            requestId,
          );
        });
    }

    const nextApprovalSnapshot =
      this.buildTenantBookingApprovalInputSnapshot(order);
    const needsApprovalReevaluation =
      this.tenantPartnerService?.needsApprovalReevaluation(
        previousApprovalSnapshot,
        nextApprovalSnapshot,
      ) ?? false;

    order.updatedAt = new Date().toISOString();
    const traceLog = this.buildTraceLog(order.orderId, "booking.updated", {
      bookingId,
      businessDispatchSubtype,
      reservationWindowStart: order.reservationWindowStart,
      reservationWindowEnd: order.reservationWindowEnd,
    });
    const prepared = { order, traceLog, previousApprovalState };
    if (!needsApprovalReevaluation) return prepared;
    const applyReevaluation = (tx?: OwnedMobilityQueryExecutor | null) =>
      this.afterMaybePromise(
        this.evaluateTenantBookingGovernance({
          tx: tx ?? null,
          afterCommit,
          order,
          operation: "update",
          previousOrder: originalOrder,
          ...(requestId ? { requestId } : {}),
        }),
        (evaluation) => {
          order.approvalState =
            this.resolveApprovalStateFromEvaluation(evaluation);
          return this.afterMaybePromise(
            this.cancelApprovalRequestsForReevaluation({
              tx: tx ?? null,
              afterCommit,
              order,
              ...(requestId ? { requestId } : {}),
            }),
            () =>
              this.afterMaybePromise(
                this.createApprovalRequestForOrder({
                  tx: tx ?? null,
                  afterCommit,
                  order,
                  evaluation,
                  ...(requestId ? { requestId } : {}),
                }),
                (approvalRequest) => {
                  order.approvalRequestIds = approvalRequest
                    ? [approvalRequest.approvalRequestId]
                    : [];
                  return approvalRequest;
                },
              ),
          );
        },
      );

    return this.afterMaybePromise(applyReevaluation(tx), () => prepared);
  }

  async cancelTenantBooking(
    tenantId: string,
    bookingId: string,
    command: CancelOwnedOrderCommand,
    requestId?: string,
  ) {
    this.assertNonBlank(tenantId, "tenantId");
    await this.resolvePersistedTenantBooking(tenantId, bookingId);
    const order = this.requireBookingOrder(bookingId, tenantId);
    const cancelled = await this.cancelOwnedOrder(
      order.orderId,
      command,
      requestId,
    );
    return this.mapOrderToBooking(cancelled);
  }

  /**
   * PARTNER-BOOKING-CANCEL-20261209: `partner/bookings` only exposed
   * create/list/get; this gives the partner ingress the same cancel path
   * `tenant/bookings` already has, plus the partner-ownership check so a
   * partner identity cannot cancel another partner's booking.
   *
   * The ownership check runs unconditionally, before the idempotency key is
   * ever consulted, so an idempotency key cannot be used to replay a cancel
   * against a booking the presented identity does not own. When an
   * `Idempotency-Key` is presented, the same key/actor/path/payload (03
   * API error contracts §3.2.6) replays the original result instead of
   * re-running `cancelOwnedOrder`, so a lost-response retry does not hit the
   * already-cancelled 409 for a booking the caller never actually heard
   * back about.
   */
  async cancelPartnerBooking(
    tenantId: string,
    bookingId: string,
    command: CancelOwnedOrderCommand,
    identity: BootstrapRequestIdentity | null | undefined,
    requestId?: string,
    idempotencyKeyHeader?: string,
  ): Promise<BookingRecord> {
    this.assertNonBlank(tenantId, "tenantId");
    await this.resolvePersistedTenantBooking(tenantId, bookingId, identity);
    const order = this.requireBookingOrder(bookingId, tenantId);
    this.assertPartnerCancelOwnership(identity, order);
    const resolvedKey = idempotencyKeyHeader?.trim() || undefined;
    if (!resolvedKey) {
      const cancelled = await this.cancelOwnedOrder(
        order.orderId,
        command,
        requestId,
      );
      return this.mapOrderToBooking(cancelled);
    }

    const idempotencyService = this.getIdempotencyService();
    // IdempotencyRepository indexes scope/key; actorId metadata alone does
    // not isolate an authorized partner key from the owning passenger.
    const result = await idempotencyService.execute<BookingRecord>({
      scope: `partner_bookings:cancel:${order.orderId}:${identity?.actorId ?? ""}`,
      idempotencyKey: resolvedKey,
      tenantId,
      actorId: identity?.actorId ?? null,
      requestPath: `/partner/bookings/${bookingId}/cancel`,
      required: false,
      payload: {
        tenantId,
        bookingId,
        reason: command.reason ?? null,
      },
      execute: async () => {
        const cancelled = await this.cancelOwnedOrder(
          order.orderId,
          command,
          requestId,
        );
        return { data: this.mapOrderToBooking(cancelled), statusCode: 200 };
      },
    });
    return result.data;
  }

  applyManualFareOverride(
    orderId: string,
    command: ApplyManualFareOverrideCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ) {
    const actor = this.requireManualFareOverrideActor(identity);
    const order = this.requireOrder(orderId);
    if (!order.fixedPrice) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "MANUAL_FARE_OVERRIDE_NOT_SUPPORTED",
        "Manual fare override is only supported for fixed-price orders.",
        {
          orderId,
        },
      );
    }
    if (["completed", "cancelled"].includes(order.status)) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "MANUAL_FARE_OVERRIDE_CLOSED_ORDER",
        "Manual fare override is not allowed after the order is closed.",
        {
          orderId,
          status: order.status,
        },
      );
    }

    const reason = this.requireNonBlankText(command.reason, "reason");
    const traceId = this.requireNonBlankText(command.traceId, "traceId");
    const previousQuotedFare = order.quotedFare
      ? { ...order.quotedFare }
      : null;
    const previousQuotedFareSource =
      order.quotedFareSource ?? "platform_pricing_rule";
    const now = new Date().toISOString();

    order.quotedFare = { ...command.fare };
    order.quotedFareSource = "ops_manual_override";
    order.quotedFareRuleVersion =
      this.normalizeNullableText(command.quotedFareRuleVersion) ??
      order.quotedFareRuleVersion;
    order.manualFareOverride = {
      actorType: actor.actorType,
      actorId: actor.actorId,
      reason,
      traceId,
      previousQuotedFare,
      previousQuotedFareSource,
      overriddenAt: now,
    };
    order.updatedAt = now;

    const traceLog = this.appendTrace(
      order.orderId,
      "pricing.manual_override",
      {
        actorType: actor.actorType,
        actorId: actor.actorId,
        reason,
        traceId,
        quotedFare: order.quotedFare,
        quotedFareSource: order.quotedFareSource,
        quotedFareRuleVersion: order.quotedFareRuleVersion,
        previousQuotedFare,
        previousQuotedFareSource,
      },
    );
    this.persistChanges(
      {
        orders: [order],
        dispatchTraceLogs: [traceLog],
      },
      "apply_manual_fare_override",
    );
    this.recordAudit(
      {
        actorId: actor.actorId,
        actorType: actor.actorType,
        tenantId: order.tenantId,
        moduleName: "order",
        actionName: "manual_fare_override",
        resourceType: "order",
        resourceId: order.orderId,
        oldValuesSummary: {
          quotedFare: previousQuotedFare,
          quotedFareSource: previousQuotedFareSource,
        },
        newValuesSummary: {
          quotedFare: order.quotedFare,
          quotedFareSource: order.quotedFareSource,
          quotedFareRuleVersion: order.quotedFareRuleVersion,
          traceId,
          reason,
        },
      },
      requestId,
    );
    this.publishOrderUpdate(order, requestId);

    return this.cloneOrder(order);
  }

  dispatchOrder(
    orderId: string,
    command: DispatchOrderCommand,
    requestId?: string,
    idempotencyKeyHeader?: string,
    options?: DispatchOrderOptions,
  ): MaybePromise<any> {
    const resolvedKey =
      idempotencyKeyHeader?.trim() ||
      command.idempotencyKey?.trim() ||
      undefined;

    if (resolvedKey || options?.required) {
      return this._executeDispatchOrderIdempotent(
        orderId,
        command,
        resolvedKey,
        requestId,
        options,
      );
    }

    return this._executeDispatchOrder(orderId, command, requestId, options);
  }

  private async _executeDispatchOrderIdempotent(
    orderId: string,
    command: DispatchOrderCommand,
    resolvedKey?: string,
    requestId?: string,
    options?: DispatchOrderOptions,
  ): Promise<any> {
    const order = this.requireOrder(orderId);
    const scope = `dispatch:order:${orderId}:assign`;
    const idempotencyService = this.getIdempotencyService();

    const result = await idempotencyService.execute<any>({
      scope,
      idempotencyKey: resolvedKey,
      tenantId: order.tenantId,
      actorId: null,
      requestPath: `/owned-mobility/orders/${orderId}/dispatch`,
      required: options?.required ?? false,
      payload: {
        ...command,
        ...(command.idempotencyKey ? { idempotencyKey: resolvedKey } : {}),
      },
      execute: async () => {
        const res = await this._executeDispatchOrder(
          orderId,
          command,
          requestId,
          options,
        );
        return {
          data: res,
          statusCode: 200,
        };
      },
    });

    return result.data;
  }

  // Capture scalar values before any asynchronous shortlist or radius read.
  // In memory, cancellation can replace objects and timeout mutates them.
  // In PostgreSQL check the same snapshot under cancellation's lock order.
  dispatchGuard(order: OwnedOrderRecord, job?: DispatchJobRecord) {
    const { orderId, status, updatedAt, aggregateVersion } = order;
    const jobId = job?.dispatchJobId;
    const jobStatus = job?.status;
    const jobUpdatedAt = job?.updatedAt;
    return (locked?: {
      order: OwnedOrderRecord;
      dispatchJobs: DispatchJobRecord[];
      assignment: DispatchAssignmentRecord | null;
    }) => {
      const current = locked?.order ?? this.requireOrder(orderId);
      const jobs = locked?.dispatchJobs ?? this.dispatchJobs;
      const target = jobId && jobs.find((j) => j.dispatchJobId === jobId);
      if (
        ["cancelled", "completed"].includes(current.status) ||
        current.status !== status ||
        current.updatedAt !== updatedAt ||
        (current.aggregateVersion ?? 1) !== (aggregateVersion ?? 1) ||
        (locked
          ? locked.assignment
          : this.getActiveDispatchAssignmentForOrder(orderId)) ||
        (jobId &&
          (!target ||
            target.status === "closed" ||
            target.status !== jobStatus ||
            target.updatedAt !== jobUpdatedAt)) ||
        jobs.some(
          (j) =>
            j.orderId === orderId &&
            j.dispatchJobId !== jobId &&
            ["matching", "reserved", "assigned"].includes(j.status),
        )
      ) {
        throw new ApiRequestError(
          409,
          "DISPATCH_ROUND_SUPERSEDED",
          "The order or dispatch round changed during matching.",
          { orderId, dispatchJobId: jobId },
        );
      }
    };
  }

  private _executeDispatchOrder(
    orderId: string,
    command: DispatchOrderCommand,
    requestId?: string,
    options?: DispatchOrderOptions,
    internal?: {
      precomputedCandidates?: DispatchCandidate[];
      previousOrderStatus?: OwnedOrderRecord["status"];
    },
  ) {
    const original = this.requireOrder(orderId);
    const repository = this.ownedMobilityRepository;
    // redispatchOrder and retry_dispatch can already have opened a job.
    // Local callers may request its ID again before selecting the driver.
    if (
      !repository?.isEnabled?.() &&
      (original.status === "redispatch_required" ||
        original.status === "ready_for_dispatch")
    ) {
      const existing = this.getActiveDispatchJobForOrder(orderId);
      if (
        existing?.status === "matching" &&
        existing.mode === command.mode &&
        !this.getActiveDispatchAssignmentForOrder(orderId)
      ) {
        return {
          dispatchJobId: existing.dispatchJobId,
          status: existing.status,
        };
      }
    }
    const guard = this.dispatchGuard(original);
    return this.afterMaybePromise(
      this.prepareDispatchOrder(
        this.cloneOrder(original),
        command,
        requestId,
        options?.autonomous ? "automatic" : "open_job",
        internal,
      ),
      (prepared) => {
        guard();
        // Legacy direct callers open jobs synchronously without a settings
        // reader. They do not run automatic offer selection. Keep the original
        // write tracking for cancellation and the HTTP job acknowledgement.
        if (!this.driverSettingsService && !options?.autonomous) {
          const pending = this.persistChanges(
            {
              ...prepared.changes,
              orders: prepared.shouldPersistOrder
                ? prepared.changes.orders
                : [],
            },
            "dispatch_order",
          );
          if (options?.required && pending)
            return pending.then(() => {
              guard();
              return prepared.apply();
            });
          return prepared.apply();
        }
        if (!repository?.isEnabled()) return prepared.apply();
        return Promise.all([...this.pendingWorkflowWrites])
          .then(() =>
            repository.withTransaction(async (tx) => {
              const locked = await repository.loadOrderCancellationForUpdate(
                tx,
                orderId,
              );
              guard(locked);
              if (prepared.shouldPersistOrder) {
                const next = prepared.changes.orders[0]!;
                next.aggregateVersion = await repository.updateOrderWithCas(
                  tx,
                  next,
                  locked.aggregateVersion,
                );
              }
              await repository.persistOrderWorkflow(tx, {
                ...prepared.changes,
                orders: [],
              });
            }),
          )
          .then(() => {
            guard();
            return prepared.apply();
          });
      },
    );
  }

  private prepareDispatchOrder(
    order: OwnedOrderRecord,
    command: DispatchOrderCommand,
    requestId?: string,
    purpose: "automatic" | "open_job" = "automatic",
    internal?: {
      precomputedCandidates?: DispatchCandidate[];
      previousOrderStatus?: OwnedOrderRecord["status"];
    },
  ) {
    const orderId = order.orderId;
    if (
      order.bookingId &&
      ["pending", "blocked", "rejected"].includes(order.approvalState)
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "BOOKING_APPROVAL_PENDING",
        "Booking cannot dispatch until tenant approval is resolved.",
        {
          orderId,
          bookingId: order.bookingId,
          approvalState: order.approvalState,
        },
      );
    }
    if (
      !["ready_for_dispatch", "created", "redispatch_required"].includes(
        order.status,
      )
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_READY_FOR_DISPATCH",
        "Order is not in a dispatchable state.",
        {
          orderId,
          status: order.status,
        },
      );
    }
    this.assertDispatchComplianceGatesClear(order);
    // Ops opens a job before picking the driver. In the confirmation window,
    // treating an empty automatic shortlist as no manual supply would put the
    // reservation on exception hold and disable the picker. A subsequent offer
    // round still selects and rechecks candidates against the driver's radius.
    const manualReservation =
      purpose === "open_job" &&
      order.dispatchSemantics === "reservation" &&
      order.status !== "redispatch_required";
    const candidateSource =
      internal?.precomputedCandidates !== undefined
        ? internal.precomputedCandidates
        : manualReservation
          ? this.listEligibleDispatchCandidates(order)
          : this.automaticDispatchCandidates(order);
    return this.afterMaybePromise(candidateSource, (candidates) =>
      this.prepareMatchingJob(
        order,
        command,
        candidates,
        requestId,
        internal?.previousOrderStatus,
      ),
    );
  }

  private prepareMatchingJob(
    order: OwnedOrderRecord,
    command: DispatchOrderCommand,
    candidates: DispatchCandidate[],
    requestId?: string,
    previousOrderStatus?: OwnedOrderRecord["status"],
  ) {
    const orderId = order.orderId;
    const now = new Date().toISOString();
    const isReservation = order.dispatchSemantics === "reservation";
    if (
      candidates.length === 0 &&
      previousOrderStatus &&
      this.isActiveTripReservation(order, previousOrderStatus)
    ) {
      throw this.buildActiveTripNoSupplyRedispatchError(
        order,
        previousOrderStatus,
      );
    }
    const initialReservationHoldStatus = order.reservationHoldStatus;
    const exceptionHoldEval = this.evaluateExceptionHoldCriteria(
      order,
      candidates.length > 0,
      now,
      initialReservationHoldStatus,
    );
    if (
      isReservation &&
      initialReservationHoldStatus === "redispatch_queue" &&
      !exceptionHoldEval.shouldHold
    ) {
      this.transitionReservationHold(order, "requested");
    }
    const dispatchJob: DispatchJobRecord = {
      dispatchJobId: randomUUID(),
      orderId,
      status:
        candidates.length > 0
          ? isReservation
            ? "reserved"
            : "matching"
          : exceptionHoldEval.shouldHold
            ? "failed"
            : isReservation
              ? "queued"
              : "failed",
      mode: command.mode,
      latestEtaMinutes: candidates[0]?.etaMinutes ?? null,
      createdAt: now,
      updatedAt: now,
    };
    const dispatchAttempt: DispatchAttemptRecord = {
      attemptId: randomUUID(),
      dispatchJobId: dispatchJob.dispatchJobId,
      orderId,
      sequence: this.nextAttemptSequence(dispatchJob.dispatchJobId),
      outcome: candidates.length > 0 ? "candidate_found" : "failed",
      reasonCode: candidates.length > 0 ? null : exceptionHoldEval.reasonCode,
      createdAt: now,
    };

    const traceLogs: DispatchTraceLogRecord[] = [];
    let shouldPersistOrder = false;

    if (candidates.length === 0) {
      shouldPersistOrder = true;
      traceLogs.push(
        ...this.applyDispatchNoSupplyPolicy(
          order,
          dispatchJob,
          now,
          exceptionHoldEval,
        ),
      );
    } else if (isReservation) {
      shouldPersistOrder = true;
      order.status = "preassigned";
      order.updatedAt = now;
      traceLogs.push(
        this.buildTraceLog(orderId, "reservation.hold.created", {
          dispatchJobId: dispatchJob.dispatchJobId,
          reservationHoldId: order.reservationHoldId,
          candidateCount: candidates.length,
          latestEtaMinutes: dispatchJob.latestEtaMinutes,
        }),
      );
    } else {
      traceLogs.push(
        this.buildTraceLog(orderId, "dispatch.matching", {
          dispatchJobId: dispatchJob.dispatchJobId,
          candidateCount: candidates.length,
        }),
      );
    }

    const changes = {
      orders: [order],
      dispatchJobs: [dispatchJob],
      dispatchAttempts: [dispatchAttempt],
      dispatchTraceLogs: traceLogs,
    };
    return {
      changes,
      shouldPersistOrder,
      apply: (projectOrder = shouldPersistOrder) => {
        if (projectOrder) this.applyAuthoritativeOrder(order);
        this.dispatchJobs = [dispatchJob, ...this.dispatchJobs];
        this.dispatchAttempts = [dispatchAttempt, ...this.dispatchAttempts];
        this.dispatchTraceLogs = [...traceLogs, ...this.dispatchTraceLogs];
        if (isReservation && candidates.length === 0) {
          this.recordReservationEscalationNotifications(
            order,
            dispatchJob.dispatchJobId,
          );
        }
        this.recordAudit(
          {
            actorId: null,
            actorType: "system",
            tenantId: null,
            moduleName: "dispatch",
            actionName: "dispatch_order",
            resourceType: "dispatch_job",
            resourceId: dispatchJob.dispatchJobId,
            newValuesSummary: {
              orderId,
              status: dispatchJob.status,
              candidateCount: candidates.length,
            },
          },
          requestId,
        );
        this.opsDispatchEventsService?.publishDispatchJobUpdated(
          orderId,
          dispatchJob,
          requestId,
        );

        return {
          dispatchJobId: dispatchJob.dispatchJobId,
          status: dispatchJob.status,
        };
      },
    };
  }

  /** Complete an exhausted autonomous round through the existing no-supply policy. */
  async completeAutonomousNoSupply(
    orderId: string,
    dispatchJobId: string,
    reasonCode: "no_eligible_candidate" | "reservation_conflicts_exhausted",
    requestId?: string,
  ): Promise<void> {
    const guard = this.dispatchGuard(
      this.requireOrder(orderId),
      this.requireDispatchJob(dispatchJobId),
    );
    if (this.ownedMobilityRepository?.isEnabled()) {
      await Promise.all([...this.pendingWorkflowWrites]);
    }
    const afterCommit: (() => void)[] = [];
    const apply = async (tx?: OwnedMobilityQueryExecutor) => {
      const current = tx
        ? await this.ownedMobilityRepository!.loadOrderCancellationForUpdate(
            tx,
            orderId,
          )
        : null;
      guard(current ?? undefined);
      const order = this.cloneOrder(
        current?.order ?? this.requireOrder(orderId),
      );
      const jobs =
        current?.dispatchJobs ??
        this.dispatchJobs.filter((j) => j.orderId === orderId);
      const currentJob = jobs.find((j) => j.dispatchJobId === dispatchJobId);
      const activeAssignment = current
        ? current.assignment
        : this.getActiveDispatchAssignmentForOrder(orderId);
      if (
        !currentJob ||
        activeAssignment ||
        jobs.some(
          (j) =>
            j.dispatchJobId !== dispatchJobId &&
            ["matching", "assigned", "reserved"].includes(j.status),
        ) ||
        [
          "cancelled",
          "completed",
          "driver_accepted",
          "enroute_pickup",
          "arrived_pickup",
          "on_trip",
        ].includes(order.status)
      ) {
        throw new ApiRequestError(
          409,
          "DISPATCH_ROUND_SUPERSEDED",
          "The dispatch round has changed; reload the original order.",
          { orderId, dispatchJobId },
        );
      }
      // An initial dispatch or a previous worker already committed this result.
      // Replaying that work must not consume another no-supply attempt.
      if (["no_supply", "failed", "queued"].includes(currentJob.status)) return;
      const dispatchJob = { ...currentJob };
      const now = new Date().toISOString();
      const traceLogs = this.applyDispatchNoSupplyPolicy(
        order,
        dispatchJob,
        now,
        this.evaluateExceptionHoldCriteria(order, false, now),
      );
      dispatchJob.updatedAt = now;
      const changes = {
        orders: [order],
        dispatchJobs: [dispatchJob],
        dispatchTraceLogs: traceLogs,
      };
      if (tx)
        await this.ownedMobilityRepository!.persistOrderWorkflow(tx, changes);
      else await this.persistChangesRequired(changes, "autonomous_no_supply");
      afterCommit.push(() => {
        guard();
        this.applyAuthoritativeOrder(order);
        this.dispatchJobs = [
          dispatchJob,
          ...this.dispatchJobs.filter((j) => j.dispatchJobId !== dispatchJobId),
        ];
        this.dispatchTraceLogs = [...traceLogs, ...this.dispatchTraceLogs];
        if (order.dispatchSemantics === "reservation")
          this.recordReservationEscalationNotifications(order, dispatchJobId);
        this.opsDispatchEventsService?.publishDispatchJobUpdated(
          orderId,
          dispatchJob,
          requestId,
        );
        this.recordAudit(
          {
            actorId: null,
            actorType: "system",
            tenantId: order.tenantId,
            moduleName: "dispatch",
            actionName: "autonomous_no_supply",
            resourceType: "dispatch_job",
            resourceId: dispatchJobId,
            newValuesSummary: {
              orderId,
              status: dispatchJob.status,
              reasonCode,
            },
          },
          requestId,
        );
      });
    };
    if (this.ownedMobilityRepository?.isEnabled()) {
      await this.ownedMobilityRepository.withTransaction((tx) => apply(tx));
    } else await apply();
    for (const publish of afterCommit) publish();
  }

  private applyDispatchNoSupplyPolicy(
    order: OwnedOrderRecord,
    dispatchJob: DispatchJobRecord,
    now: string,
    exceptionHoldEval: {
      shouldHold: boolean;
      reasonCode: ExceptionHoldReasonCode;
    },
  ): DispatchTraceLogRecord[] {
    const orderId = order.orderId;
    const isReservation = order.dispatchSemantics === "reservation";
    const traceLogs: DispatchTraceLogRecord[] = [];
    dispatchJob.status =
      isReservation && !exceptionHoldEval.shouldHold ? "queued" : "failed";
    order.updatedAt = now;
    if (isReservation && !exceptionHoldEval.shouldHold) {
      order.status = "redispatch_required";
      this.transitionReservationHold(order, "redispatch_queue");
      traceLogs.push(
        this.buildTraceLog(orderId, "dispatch.failed", {
          dispatchJobId: dispatchJob.dispatchJobId,
          reasonCode: exceptionHoldEval.reasonCode,
        }),
      );
      traceLogs.push(
        this.buildTraceLog(orderId, "queue.entry.created", {
          dispatchJobId: dispatchJob.dispatchJobId,
          queueType: "redispatch",
          reasonCode: exceptionHoldEval.reasonCode,
        }),
      );
    } else if (isReservation) {
      order.status = "exception_hold";
      this.transitionReservationHold(order, "exception_hold");
      order.exceptionHold = this.createExceptionHoldRecord(
        exceptionHoldEval.reasonCode,
        dispatchJob.dispatchJobId,
        now,
        {
          isReservation: true,
          isWithinConfirmationWindow: true,
          hasEligibleSupply: false,
          reasonCode: exceptionHoldEval.reasonCode,
        },
      );
      traceLogs.push(
        this.buildTraceLog(orderId, "dispatch.failed", {
          dispatchJobId: dispatchJob.dispatchJobId,
          reasonCode: exceptionHoldEval.reasonCode,
        }),
      );
      traceLogs.push(
        this.buildTraceLog(orderId, "order.exception_hold", {
          dispatchJobId: dispatchJob.dispatchJobId,
          reasonCode: exceptionHoldEval.reasonCode,
          exceptionHoldCriteria: {
            isReservation: true,
            isWithinConfirmationWindow: true,
            hasEligibleSupply: false,
          },
        }),
      );
    } else {
      const escalationAction = this.resolveNoSupplyEscalation(order);
      if (escalationAction === "move_to_delayed_queue") {
        order.status = "delayed_queue";
        order.queueFamily = "delayed_retry_queue";
        order.queueEntryReason = "no_supply_delayed_retry";
        dispatchJob.status = "no_supply";
        order.noSupplyEscalation = {
          orderId,
          dispatchJobId: dispatchJob.dispatchJobId,
          attemptCount: order.dispatchAttemptCount + 1,
          lastAttemptAt: now,
          escalationAction,
          escalatedAt: now,
          resolvedAt: null,
        };
        traceLogs.push(
          this.buildTraceLog(orderId, "dispatch.no_supply_delayed", {
            dispatchJobId: dispatchJob.dispatchJobId,
            reasonCode: exceptionHoldEval.reasonCode,
            escalationAction,
            attemptCount: order.dispatchAttemptCount + 1,
          }),
        );
      } else if (escalationAction === "escalate_to_ops") {
        order.status = "no_supply";
        order.queueFamily = "manual_review_queue";
        order.queueEntryReason = "no_supply_escalated_to_ops";
        dispatchJob.status = "no_supply";
        order.noSupplyEscalation = {
          orderId,
          dispatchJobId: dispatchJob.dispatchJobId,
          attemptCount: order.dispatchAttemptCount + 1,
          lastAttemptAt: now,
          escalationAction,
          escalatedAt: now,
          resolvedAt: null,
        };
        traceLogs.push(
          this.buildTraceLog(orderId, "dispatch.no_supply_escalated", {
            dispatchJobId: dispatchJob.dispatchJobId,
            reasonCode: exceptionHoldEval.reasonCode,
            escalationAction,
            attemptCount: order.dispatchAttemptCount + 1,
          }),
        );
      } else {
        order.status = "dispatch_failed";
        traceLogs.push(
          this.buildTraceLog(orderId, "dispatch.failed", {
            dispatchJobId: dispatchJob.dispatchJobId,
            reasonCode: exceptionHoldEval.reasonCode,
          }),
        );
      }
      order.dispatchAttemptCount += 1;
      order.lastDispatchFailureReason = exceptionHoldEval.reasonCode;
    }
    return traceLogs;
  }

  redispatchOrder(
    orderId: string,
    command: RedispatchOrderCommand,
    requestId?: string,
    idempotencyKeyHeader?: string,
    options?: { required?: boolean },
  ): MaybePromise<any> {
    const resolvedKey =
      idempotencyKeyHeader?.trim() ||
      command.idempotencyKey?.trim() ||
      undefined;

    if (resolvedKey || options?.required) {
      return this._executeRedispatchOrderIdempotent(
        orderId,
        command,
        resolvedKey,
        requestId,
        options,
      );
    }

    return this._executeRedispatchOrder(orderId, command, requestId);
  }

  private async _executeRedispatchOrderIdempotent(
    orderId: string,
    command: RedispatchOrderCommand,
    resolvedKey?: string,
    requestId?: string,
    options?: { required?: boolean },
  ): Promise<any> {
    const order = this.requireOrder(orderId);
    const scope = `dispatch:order:${orderId}:assign`;
    const idempotencyService = this.getIdempotencyService();

    const result = await idempotencyService.execute<any>({
      scope,
      idempotencyKey: resolvedKey,
      tenantId: order.tenantId,
      actorId: null,
      requestPath: `/owned-mobility/orders/${orderId}/redispatch`,
      required: options?.required ?? false,
      payload: {
        ...command,
        ...(command.idempotencyKey ? { idempotencyKey: resolvedKey } : {}),
      },
      execute: async () => {
        const res = await this._executeRedispatchOrder(
          orderId,
          command,
          requestId,
        );
        return {
          data: res,
          statusCode: 200,
        };
      },
    });

    return result.data;
  }

  private _executeRedispatchOrder(
    orderId: string,
    command: RedispatchOrderCommand,
    requestId?: string,
  ): MaybePromise<any> {
    if (!command.reasonCode?.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "REDISPATCH_REASON_REQUIRED",
        "Redispatch reason is required.",
      );
    }
    if (this.ownedMobilityRepository?.isEnabled()) {
      return this.redispatchOrderDurably(orderId, command, requestId);
    }
    const order = this.requireOrder(orderId);
    if (
      order.status === "exception_hold" ||
      order.reservationHoldStatus === "exception_hold"
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "EXCEPTION_HOLD_REQUIRES_RESOLUTION",
        "Exception-hold orders must be released or cancelled through resolveExceptionHold before redispatch.",
        {
          orderId,
          status: order.status,
          reservationHoldStatus: order.reservationHoldStatus,
        },
      );
    }
    this.assertOrderOpenForRedispatch(order);

    // Version-safe redispatch. The guard runs before any mutation below so a
    // rejected stale event leaves the order completely untouched.
    const currentAssignmentVersion = this.currentAssignmentVersion(orderId);
    if (
      command.expectedAssignmentVersion !== undefined &&
      command.expectedAssignmentVersion !== null &&
      currentAssignmentVersion > command.expectedAssignmentVersion
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "STALE_REDISPATCH_EVENT",
        "The redispatch request is stale and cannot replace a newer assignment.",
        {
          orderId,
          currentAssignmentVersion,
          expectedAssignmentVersion: command.expectedAssignmentVersion,
        },
      );
    }

    const previousStatus = order.status;
    const commitInMemoryRedispatch = (
      precomputedCandidates?: DispatchCandidate[],
    ) => {
      const liveOrder = this.requireOrder(orderId);
      if (
        liveOrder.status === "exception_hold" ||
        liveOrder.reservationHoldStatus === "exception_hold"
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "EXCEPTION_HOLD_REQUIRES_RESOLUTION",
          "Exception-hold orders must be released or cancelled through resolveExceptionHold before redispatch.",
          {
            orderId,
            status: liveOrder.status,
            reservationHoldStatus: liveOrder.reservationHoldStatus,
          },
        );
      }
      this.assertOrderOpenForRedispatch(liveOrder);
      const liveAssignment = this.dispatchAssignments.find(
        (assignment) =>
          assignment.orderId === orderId &&
          ["assigned", "accepted"].includes(assignment.status),
      );
      const liveAssignmentVersion = this.currentAssignmentVersion(orderId);
      if (
        command.expectedAssignmentVersion !== undefined &&
        command.expectedAssignmentVersion !== null &&
        liveAssignmentVersion > command.expectedAssignmentVersion
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "STALE_REDISPATCH_EVENT",
          "The redispatch request is stale and cannot replace a newer assignment.",
          {
            orderId,
            currentAssignmentVersion: liveAssignmentVersion,
            expectedAssignmentVersion: command.expectedAssignmentVersion,
          },
        );
      }

      const now = new Date().toISOString();

      liveOrder.status = "redispatch_required";
      liveOrder.dispatchAttemptCount += 1;
      liveOrder.lastDispatchFailureReason = command.reasonCode;
      liveOrder.updatedAt = now;

      const latestTask = liveAssignment
        ? this.driverTasks.find(
            (task) =>
              task.assignmentId === liveAssignment.assignmentId &&
              !["completed", "cancelled", "rejected"].includes(task.status),
          )
        : null;
      if (liveAssignment) {
        liveAssignment.status = "cancelled";
        liveAssignment.updatedAt = now;
      }
      if (latestTask) {
        latestTask.status = "cancelled";
        latestTask.completedAt = now;
      }

      // Match redispatchOrderDurably: retire this order's previous jobs
      // before opening another. An outstanding shortlist for one of those
      // jobs will observe the closure in dispatchGuard.
      for (const job of this.dispatchJobs) {
        if (job.orderId === orderId && job.status !== "closed") {
          job.status = "closed";
          job.updatedAt = now;
        }
      }

      const traceLog = this.appendTrace(
        orderId,
        "dispatch.redispatch_required",
        {
          reasonCode: command.reasonCode,
          reasonNote: command.reasonNote ?? null,
          operatorId: command.operatorId ?? null,
          escalationTarget: command.escalationTarget ?? null,
          attemptCount: liveOrder.dispatchAttemptCount,
        },
      );
      this.persistChanges(
        {
          orders: [liveOrder],
          ...(liveAssignment ? { dispatchAssignments: [liveAssignment] } : {}),
          ...(latestTask ? { driverTasks: [latestTask] } : {}),
          dispatchTraceLogs: [traceLog],
        },
        "redispatch_order",
      );

      this.recordAudit(
        {
          actorId: command.operatorId ?? null,
          actorType: command.operatorId ? "ops_user" : "system",
          tenantId: liveOrder.tenantId,
          moduleName: "dispatch",
          actionName: "redispatch_order",
          resourceType: "order",
          resourceId: orderId,
          newValuesSummary: {
            reasonCode: command.reasonCode,
            reasonNote: command.reasonNote ?? null,
            escalationTarget: command.escalationTarget ?? null,
            status: liveOrder.status,
            attemptCount: liveOrder.dispatchAttemptCount,
          },
        },
        requestId,
      );
      if (latestTask) {
        this.ownedMobilityTaskEventsService.publishTaskCancelled(
          latestTask,
          liveOrder,
          requestId,
        );
      }

      return this._executeDispatchOrder(
        orderId,
        { mode: "auto" },
        requestId,
        undefined,
        {
          ...(precomputedCandidates !== undefined
            ? { precomputedCandidates }
            : {}),
          previousOrderStatus: previousStatus,
        },
      );
    };

    if (this.isActiveTripReservation(order, previousStatus)) {
      return this.afterMaybePromise(
        this.automaticDispatchCandidates(order),
        (candidates) => {
          const currentDriverId =
            this.getActiveDispatchAssignmentForOrder(orderId)?.driverId;
          if (!this.hasEligibleReplacementDriver(candidates, currentDriverId)) {
            throw this.buildActiveTripNoSupplyRedispatchError(
              order,
              previousStatus,
            );
          }
          return commitInMemoryRedispatch(candidates);
        },
      );
    }

    return commitInMemoryRedispatch();
  }

  private static readonly ACTIVE_TRIP_ORDER_STATUSES: ReadonlySet<
    OwnedOrderRecord["status"]
  > = new Set([
    "driver_accepted",
    "enroute_pickup",
    "arrived_pickup",
    "on_trip",
  ]);

  private isActiveTripReservation(
    order: Pick<OwnedOrderRecord, "dispatchSemantics">,
    status: OwnedOrderRecord["status"],
  ): boolean {
    return (
      order.dispatchSemantics === "reservation" &&
      OwnedMobilityService.ACTIVE_TRIP_ORDER_STATUSES.has(status)
    );
  }

  private hasEligibleReplacementDriver(
    candidates: readonly DispatchCandidate[],
    currentDriverId: string | null | undefined,
  ): boolean {
    return candidates.some(
      (candidate) => candidate.driverId !== currentDriverId,
    );
  }

  private buildActiveTripNoSupplyRedispatchError(
    order: OwnedOrderRecord,
    previousStatus: OwnedOrderRecord["status"],
  ): ApiRequestError {
    return new ApiRequestError(
      HttpStatus.CONFLICT,
      "ORDER_NOT_READY_FOR_DISPATCH",
      "Active-trip reservation cannot enter no-supply queue or exception hold without an eligible replacement driver.",
      {
        orderId: order.orderId,
        status: previousStatus,
        reservationHoldStatus: order.reservationHoldStatus,
        reasonCode: "no_eligible_supply",
      },
    );
  }

  /**
   * The hold table lets a released reservation re-enter the queue, so it no
   * longer stops a closed order by accident. `proof_pending` is a finished
   * trip that only lacks its proof.
   */
  private assertOrderOpenForRedispatch(order: OwnedOrderRecord) {
    if (["cancelled", "completed", "proof_pending"].includes(order.status)) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_READY_FOR_DISPATCH",
        "Order cannot be redispatched.",
        { orderId: order.orderId, status: order.status },
      );
    }
  }

  private async redispatchOrderDurably(
    orderId: string,
    command: RedispatchOrderCommand,
    requestId?: string,
  ) {
    const repository = this.ownedMobilityRepository!;
    await Promise.all([...this.pendingWorkflowWrites]);
    const committed = await repository.withTransaction(async (tx) => {
      // Share cancellation's assignment -> task -> jobs -> order locks and
      // discovery fence. No cached workflow may revive a terminal order.
      const current = await repository.loadOrderCancellationForUpdate(
        tx,
        orderId,
      );
      const order = this.cloneOrder(current.order);
      if (
        order.status === "exception_hold" ||
        order.reservationHoldStatus === "exception_hold"
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "EXCEPTION_HOLD_REQUIRES_RESOLUTION",
          "Exception-hold orders require resolution before redispatch.",
        );
      }
      this.assertOrderOpenForRedispatch(order);
      if (
        command.expectedAssignmentVersion != null &&
        current.assignmentVersion > command.expectedAssignmentVersion
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "STALE_REDISPATCH_EVENT",
          "The redispatch request is stale.",
        );
      }
      const previousStatus = order.status;
      let precomputedCandidates: DispatchCandidate[] | undefined;
      if (this.isActiveTripReservation(order, previousStatus)) {
        precomputedCandidates = await this.automaticDispatchCandidates(order);
        if (
          !this.hasEligibleReplacementDriver(
            precomputedCandidates,
            current.assignment?.driverId,
          )
        ) {
          throw this.buildActiveTripNoSupplyRedispatchError(
            order,
            previousStatus,
          );
        }
      }
      const now = new Date().toISOString();
      const closed = current.assignment
        ? await this.closeSupersededDispatchAssignment(
            tx,
            current.assignment.assignmentId,
            now,
          )
        : null;
      if (current.assignment && !closed) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "REDISPATCH_ASSIGNMENT_ALREADY_CLOSED",
          "Assignment state requires reconciliation.",
        );
      }
      order.status = "redispatch_required";
      order.dispatchAttemptCount += 1;
      order.lastDispatchFailureReason = command.reasonCode;
      order.updatedAt = now;
      const prepared = await this.prepareDispatchOrder(
        order,
        { mode: "auto" },
        requestId,
        "automatic",
        {
          ...(precomputedCandidates !== undefined
            ? { precomputedCandidates }
            : {}),
          previousOrderStatus: previousStatus,
        },
      );
      const closedJobs = current.dispatchJobs.map((job) => ({
        ...job,
        status: "closed" as const,
        updatedAt: now,
      }));
      const trace = this.buildTraceLog(
        orderId,
        "dispatch.redispatch_required",
        {
          reasonCode: command.reasonCode,
          reasonNote: command.reasonNote ?? null,
          operatorId: command.operatorId ?? null,
          escalationTarget: command.escalationTarget ?? null,
          attemptCount: order.dispatchAttemptCount,
        },
      );
      prepared.changes.dispatchTraceLogs.unshift(trace);
      await repository.persistOrderWorkflow(tx, {
        ...prepared.changes,
        dispatchJobs: [...closedJobs, ...prepared.changes.dispatchJobs],
      });
      return { prepared, closed, closedJobs, order };
    });
    const { prepared, closed, closedJobs, order } = committed;
    for (const job of closedJobs) {
      this.dispatchJobs = [
        job,
        ...this.dispatchJobs.filter(
          (item) => item.dispatchJobId !== job.dispatchJobId,
        ),
      ];
    }
    if (closed) {
      this.dispatchAssignments = [
        closed.assignment,
        ...this.dispatchAssignments.filter(
          (item) => item.assignmentId !== closed.assignment.assignmentId,
        ),
      ];
      if (closed.task)
        this.driverTasks = [
          closed.task,
          ...this.driverTasks.filter(
            (item) => item.taskId !== closed.task!.taskId,
          ),
        ];
    }
    const result = prepared.apply(true);
    this.recordAudit(
      {
        actorId: command.operatorId ?? null,
        actorType: command.operatorId ? "ops_user" : "system",
        tenantId: order.tenantId,
        moduleName: "dispatch",
        actionName: "redispatch_order",
        resourceType: "order",
        resourceId: orderId,
        newValuesSummary: {
          reasonCode: command.reasonCode,
          status: order.status,
          attemptCount: order.dispatchAttemptCount,
        },
      },
      requestId,
    );
    if (closed?.task)
      this.ownedMobilityTaskEventsService.publishTaskCancelled(
        closed.task,
        order,
        requestId,
      );
    return result;
  }

  resolveExceptionHold(
    orderId: string,
    command: ResolveExceptionHoldCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ): MaybePromise<OwnedOrderRecord> {
    const order = this.requireOrder(orderId);
    const actor = this.requireExceptionHoldActor(identity, command.operatorId);
    const reason = this.requireNonBlankText(command.reason, "reason");
    const traceId = this.requireNonBlankText(command.traceId, "traceId");

    if (order.status !== "exception_hold") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_IN_EXCEPTION_HOLD",
        "Order is not in exception hold state.",
        {
          orderId,
          status: order.status,
        },
      );
    }

    if (order.reservationHoldStatus !== "exception_hold") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "RESERVATION_HOLD_NOT_EXCEPTION",
        "Reservation hold is not in exception_hold state.",
        {
          orderId,
          reservationHoldStatus: order.reservationHoldStatus,
        },
      );
    }

    const now = new Date().toISOString();
    const downstreamReview = this.listDownstreamReviewDuties(order);
    const exceptionHoldRecord =
      order.exceptionHold ??
      this.createExceptionHoldRecord(
        "manual_escalation",
        this.findLatestOpenDispatchJob(orderId)?.dispatchJobId ?? null,
        now,
        {
          isReservation: true,
          isWithinConfirmationWindow: true,
          hasEligibleSupply: false,
          reasonCode: "manual_escalation",
        },
      );

    if (command.resolution === "cancel_order") {
      this.transitionReservationHold(order, "released");
      order.reservationHoldExpiresAt = now;
      exceptionHoldRecord.resolution = {
        resolution: "cancel_order",
        actorType: actor.actorType,
        actorId: actor.actorId,
        reason,
        traceId,
        resolvedAt: now,
        downstreamReviewerLabels: downstreamReview.labels,
        downstreamStages: downstreamReview.stages,
      };
      order.exceptionHold = exceptionHoldRecord;
      const traceLog = this.appendTrace(
        orderId,
        "exception_hold.resolved.cancel",
        {
          operatorId: actor.actorId,
          actorId: actor.actorId,
          actorType: actor.actorType,
          reason,
          resolution: "cancel_order",
          traceId,
          downstreamReviewerLabels: downstreamReview.labels,
          downstreamStages: downstreamReview.stages,
        },
      );
      const cancelReason = `Exception hold resolved: ${reason}`;
      order.status = "cancelled";
      order.cancelledAt = now;
      order.cancelReason = cancelReason;
      order.updatedAt = now;

      const dispatchJob = this.findLatestOpenDispatchJob(orderId);
      if (dispatchJob) {
        dispatchJob.status = "closed";
        dispatchJob.updatedAt = now;
      }

      const cancelTraceLog = this.appendTrace(orderId, "order.cancelled", {
        reason: cancelReason,
      });
      this.persistChanges(
        {
          orders: [order],
          ...(dispatchJob ? { dispatchJobs: [dispatchJob] } : {}),
          dispatchTraceLogs: [traceLog, cancelTraceLog],
        },
        "resolve_exception_hold_cancel",
      );
      this.recordAudit(
        {
          actorId: actor.actorId,
          actorType: actor.actorType,
          tenantId: order.tenantId,
          moduleName: "dispatch",
          actionName: "resolve_exception_hold",
          resourceType: "order",
          resourceId: orderId,
          newValuesSummary: {
            resolution: "cancel_order",
            reason,
            status: order.status,
            traceId,
            downstreamReviewerLabels: downstreamReview.labels,
            downstreamStages: downstreamReview.stages,
          },
        },
        requestId,
      );
      void this.publishTenantOrderWebhook(order, "order.cancelled", now, {
        cancelledAt: order.cancelledAt,
        cancelReason: order.cancelReason,
      });
      void this.publishLatestDispatchJobUpdate(orderId, requestId);
      return this.cloneOrder(order);
    }

    // resolution === "release_to_dispatch"
    this.transitionReservationHold(order, "requested");
    order.status = "ready_for_dispatch";
    order.reservationHoldExpiresAt = now;
    order.updatedAt = now;
    exceptionHoldRecord.resolution = {
      resolution: "release_to_dispatch",
      actorType: actor.actorType,
      actorId: actor.actorId,
      reason,
      traceId,
      resolvedAt: now,
      downstreamReviewerLabels: downstreamReview.labels,
      downstreamStages: downstreamReview.stages,
    };
    order.exceptionHold = exceptionHoldRecord;

    const traceLog = this.appendTrace(
      orderId,
      "exception_hold.resolved.release",
      {
        operatorId: actor.actorId,
        actorId: actor.actorId,
        actorType: actor.actorType,
        reason,
        resolution: "release_to_dispatch",
        traceId,
        downstreamReviewerLabels: downstreamReview.labels,
        downstreamStages: downstreamReview.stages,
      },
    );
    this.persistChanges(
      {
        orders: [order],
        dispatchTraceLogs: [traceLog],
      },
      "resolve_exception_hold_release",
    );
    this.recordAudit(
      {
        actorId: actor.actorId,
        actorType: actor.actorType,
        tenantId: order.tenantId,
        moduleName: "dispatch",
        actionName: "resolve_exception_hold",
        resourceType: "order",
        resourceId: orderId,
        newValuesSummary: {
          resolution: "release_to_dispatch",
          reason,
          status: order.status,
          traceId,
          downstreamReviewerLabels: downstreamReview.labels,
          downstreamStages: downstreamReview.stages,
        },
      },
      requestId,
    );
    this.publishOrderUpdate(order, requestId);

    return this.cloneOrder(order);
  }

  requestExceptionOverride(
    orderId: string,
    command: RequestExceptionOverrideCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ) {
    const order = this.requireOrder(orderId);
    const actor = this.requireExceptionHoldActor(identity, command.operatorId);
    const reason = this.requireNonBlankText(command.reason, "reason");

    if (order.status !== "exception_hold") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_IN_EXCEPTION_HOLD",
        "Order is not in exception hold state.",
        { orderId, status: order.status },
      );
    }

    if (!order.exceptionHold) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "EXCEPTION_HOLD_RECORD_MISSING",
        "Exception hold record is missing.",
        { orderId },
      );
    }

    const existingRequest = order.exceptionHold.overrideRequest;
    if (existingRequest && existingRequest.status === "pending_approval") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "OVERRIDE_REQUEST_ALREADY_PENDING",
        "An override request is already pending approval for this order.",
        { orderId, overrideRequestId: existingRequest.overrideRequestId },
      );
    }

    const now = new Date().toISOString();
    const expiresInMinutes = command.expiresInMinutes ?? 30;
    const expiresAt = new Date(
      Date.now() + expiresInMinutes * 60_000,
    ).toISOString();

    const overrideRequest: OverrideRequestRecord = {
      overrideRequestId: `ovr-${randomUUID()}`,
      orderId,
      overrideType: command.overrideType,
      status: "pending_approval",
      requestedBy: {
        actorType: actor.actorType,
        actorId: actor.actorId,
      },
      reason,
      requestedAt: now,
      expiresAt,
      approval: null,
      rejection: null,
      expiredAt: null,
    };

    order.exceptionHold.overrideRequest = overrideRequest;
    order.updatedAt = now;

    const traceLog = this.appendTrace(
      orderId,
      "exception_hold.override_requested",
      {
        overrideRequestId: overrideRequest.overrideRequestId,
        overrideType: command.overrideType,
        actorId: actor.actorId,
        actorType: actor.actorType,
        reason,
        expiresAt,
      },
    );
    this.persistChanges(
      { orders: [order], dispatchTraceLogs: [traceLog] },
      "request_exception_override",
    );
    this.recordAudit(
      {
        actorId: actor.actorId,
        actorType: actor.actorType,
        tenantId: order.tenantId,
        moduleName: "dispatch",
        actionName: "request_exception_override",
        resourceType: "order",
        resourceId: orderId,
        newValuesSummary: {
          overrideRequestId: overrideRequest.overrideRequestId,
          overrideType: command.overrideType,
          reason,
          expiresAt,
        },
      },
      requestId,
    );
    this.publishOrderUpdate(order, requestId);

    return this.cloneOrder(order);
  }

  approveExceptionOverride(
    orderId: string,
    command: ApproveExceptionOverrideCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ) {
    const order = this.requireOrder(orderId);
    const actor = this.requireExceptionHoldActor(identity, command.operatorId);
    const approvalNote = this.requireNonBlankText(
      command.approvalNote,
      "approvalNote",
    );

    if (order.status !== "exception_hold") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_IN_EXCEPTION_HOLD",
        "Order is not in exception hold state.",
        { orderId, status: order.status },
      );
    }

    if (!order.exceptionHold?.overrideRequest) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "NO_OVERRIDE_REQUEST_PENDING",
        "No override request is pending for this order.",
        { orderId },
      );
    }

    const overrideRequest = order.exceptionHold.overrideRequest;
    if (overrideRequest.status !== "pending_approval") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "OVERRIDE_REQUEST_NOT_PENDING",
        "Override request is not in pending_approval state.",
        { orderId, status: overrideRequest.status },
      );
    }

    const now = new Date().toISOString();

    if (now > overrideRequest.expiresAt) {
      overrideRequest.status = "expired";
      overrideRequest.expiredAt = now;
      order.updatedAt = now;
      const expireTrace = this.appendTrace(
        orderId,
        "exception_hold.override_expired",
        {
          overrideRequestId: overrideRequest.overrideRequestId,
        },
      );
      this.persistChanges(
        { orders: [order], dispatchTraceLogs: [expireTrace] },
        "expire_exception_override",
      );
      this.recordAudit(
        {
          actorId: actor.actorId,
          actorType: actor.actorType,
          tenantId: order.tenantId,
          moduleName: "dispatch",
          actionName: "expire_exception_override",
          resourceType: "order",
          resourceId: orderId,
          newValuesSummary: {
            overrideRequestId: overrideRequest.overrideRequestId,
            overrideType: overrideRequest.overrideType,
            expiresAt: overrideRequest.expiresAt,
            requestedBy: overrideRequest.requestedBy.actorId,
          },
        },
        requestId,
      );
      this.publishOrderUpdate(order, requestId);
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "OVERRIDE_REQUEST_EXPIRED",
        "Override request has expired and can no longer be approved.",
        {
          orderId,
          overrideRequestId: overrideRequest.overrideRequestId,
          expiresAt: overrideRequest.expiresAt,
        },
      );
    }

    if (overrideRequest.requestedBy.actorId === actor.actorId) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "OVERRIDE_SELF_APPROVAL_FORBIDDEN",
        "The same actor who requested the override cannot approve it.",
        { orderId, actorId: actor.actorId },
      );
    }

    overrideRequest.status = "approved";
    overrideRequest.approval = {
      actorType: actor.actorType,
      actorId: actor.actorId,
      approvalNote,
      approvedAt: now,
    };
    order.updatedAt = now;

    const traceLog = this.appendTrace(
      orderId,
      "exception_hold.override_approved",
      {
        overrideRequestId: overrideRequest.overrideRequestId,
        overrideType: overrideRequest.overrideType,
        approverActorId: actor.actorId,
        approverActorType: actor.actorType,
        approvalNote,
      },
    );

    const resolveCommand: ResolveExceptionHoldCommand = {
      resolution: overrideRequest.overrideType,
      reason: `Override approved: ${overrideRequest.reason} — ${approvalNote}`,
      traceId: overrideRequest.overrideRequestId,
    };

    this.persistChanges(
      { orders: [order], dispatchTraceLogs: [traceLog] },
      "approve_exception_override",
    );
    this.recordAudit(
      {
        actorId: actor.actorId,
        actorType: actor.actorType,
        tenantId: order.tenantId,
        moduleName: "dispatch",
        actionName: "approve_exception_override",
        resourceType: "order",
        resourceId: orderId,
        newValuesSummary: {
          overrideRequestId: overrideRequest.overrideRequestId,
          overrideType: overrideRequest.overrideType,
          approvalNote,
          requestedBy: overrideRequest.requestedBy.actorId,
        },
      },
      requestId,
    );

    return this.resolveExceptionHold(
      orderId,
      resolveCommand,
      identity,
      requestId,
    );
  }

  rejectExceptionOverride(
    orderId: string,
    command: RejectExceptionOverrideCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ) {
    const order = this.requireOrder(orderId);
    const actor = this.requireExceptionHoldActor(identity, command.operatorId);
    const rejectionReason = this.requireNonBlankText(
      command.rejectionReason,
      "rejectionReason",
    );

    if (order.status !== "exception_hold") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_IN_EXCEPTION_HOLD",
        "Order is not in exception hold state.",
        { orderId, status: order.status },
      );
    }

    if (!order.exceptionHold?.overrideRequest) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "NO_OVERRIDE_REQUEST_PENDING",
        "No override request is pending for this order.",
        { orderId },
      );
    }

    const overrideRequest = order.exceptionHold.overrideRequest;
    if (overrideRequest.status !== "pending_approval") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "OVERRIDE_REQUEST_NOT_PENDING",
        "Override request is not in pending_approval state.",
        { orderId, status: overrideRequest.status },
      );
    }

    const now = new Date().toISOString();
    overrideRequest.status = "rejected";
    overrideRequest.rejection = {
      actorType: actor.actorType,
      actorId: actor.actorId,
      rejectionReason,
      rejectedAt: now,
    };
    order.updatedAt = now;

    const traceLog = this.appendTrace(
      orderId,
      "exception_hold.override_rejected",
      {
        overrideRequestId: overrideRequest.overrideRequestId,
        overrideType: overrideRequest.overrideType,
        rejectorActorId: actor.actorId,
        rejectorActorType: actor.actorType,
        rejectionReason,
      },
    );
    this.persistChanges(
      { orders: [order], dispatchTraceLogs: [traceLog] },
      "reject_exception_override",
    );
    this.recordAudit(
      {
        actorId: actor.actorId,
        actorType: actor.actorType,
        tenantId: order.tenantId,
        moduleName: "dispatch",
        actionName: "reject_exception_override",
        resourceType: "order",
        resourceId: orderId,
        newValuesSummary: {
          overrideRequestId: overrideRequest.overrideRequestId,
          overrideType: overrideRequest.overrideType,
          rejectionReason,
          requestedBy: overrideRequest.requestedBy.actorId,
        },
      },
      requestId,
    );
    this.publishOrderUpdate(order, requestId);

    return this.cloneOrder(order);
  }

  listDispatchJobs(view: "status"): Pick<DispatchJobRecord, "status">[];
  listDispatchJobs(): DispatchJobRecord[];
  listDispatchJobs(view?: "status") {
    // A status count needs neither an order lookup nor a live ETA. Never
    // return stored ETAs on this path as if they were current.
    if (view === "status")
      return this.dispatchJobs.map(({ status }) => ({ status }));
    return this.buildDispatchJobSnapshots(this.dispatchJobs);
  }

  async listDispatchJobsForRead(
    window?: OpenOrRecentWindow,
    orderId?: string,
    view?: "dashboard",
  ) {
    if (!this.ownedMobilityRepository?.isEnabled()) {
      if (orderId !== undefined)
        return this.buildDispatchJobSnapshots(
          this.dispatchJobs.filter((job) => job.orderId === orderId),
        );
      if (!window) return this.listDispatchJobs();
      const inWindow = new Map(
        this.orders
          .filter((order) => isOrderOpenOrRecent(order, window))
          .map((order) => [order.orderId, order]),
      );
      return this.buildDispatchJobSnapshots(
        this.dispatchJobs.filter((job) => {
          const order = inWindow.get(job.orderId);
          return (
            order &&
            (view !== "dashboard" ||
              isOrderOpenOrRecent(order, "open") ||
              PENDING_DISPATCH_JOB_STATUSES.has(job.status))
          );
        }),
        inWindow,
      );
    }
    const jobs = await this.ownedMobilityRepository.listDispatchJobsForRead(
      window,
      orderId,
      view === "dashboard" ? [...PENDING_DISPATCH_JOB_STATUSES] : undefined,
    );
    // Fetch only open orders from the committed source. A missing or closed
    // row must never fall back to an older in-memory copy.
    const orderIds = [
      ...new Set(jobs.filter(hasLiveDispatchEta).map((job) => job.orderId)),
    ];
    const orders = await this.listOrdersForRead(orderIds, "open");
    return this.buildDispatchJobSnapshots(
      jobs,
      new Map(orders.map((order) => [order.orderId, order])),
    );
  }

  listDispatchTrace(orderId: string) {
    this.requireOrder(orderId);
    return this.dispatchTraceLogs
      .filter((traceLog) => traceLog.orderId === orderId)
      .map((traceLog) => this.cloneTraceLog(traceLog));
  }

  async listDispatchCandidates(
    dispatchJobId: string,
    includeIneligible = false,
  ): Promise<DispatchCandidate[]> {
    const dispatchJob = this.requireDispatchJob(dispatchJobId);
    const order = this.requireOrder(dispatchJob.orderId);
    await this.prepareDispatchEligibility(order);
    const candidates = await this.listDispatchCandidatesWithEligibility(
      dispatchJob,
      order,
      includeIneligible,
    );
    return candidates.map((candidate) => ({ ...candidate }));
  }

  private buildDispatchJobSnapshots(
    jobs: DispatchJobRecord[],
    orders = new Map(this.orders.map((order) => [order.orderId, order])),
  ) {
    const read = () =>
      jobs.map((job) =>
        this.buildDispatchJobSnapshot(job, orders.get(job.orderId)),
      );
    return (
      this.regulatoryRegistryService.withDispatchListSupply?.(read) ?? read()
    );
  }

  private buildDispatchJobSnapshot(
    dispatchJob: DispatchJobRecord,
    order: OwnedOrderRecord | undefined,
  ) {
    if (
      !order ||
      !hasLiveDispatchEta(dispatchJob) ||
      !isOrderOpenOrRecent(order, "open")
    ) {
      return { ...dispatchJob };
    }

    let liveCandidates: DispatchCandidate[];
    try {
      liveCandidates = this.listEligibleDispatchCandidates(order);
    } catch (error) {
      // Historical dispatch jobs may reference a service product that was later
      // deactivated (for example after a temporary category is restored to
      // inactive). Keep the stored snapshot rather than failing the whole
      // GET /api/dispatch/tasks list read with HTTP 404.
      if (
        error instanceof ApiRequestError &&
        error.code === "SERVICE_PRODUCT_INACTIVE"
      ) {
        return { ...dispatchJob };
      }
      throw error;
    }

    return {
      ...dispatchJob,
      latestEtaMinutes:
        liveCandidates[0]?.etaMinutes ?? dispatchJob.latestEtaMinutes,
    };
  }

  assignDispatch(
    command: AssignDispatchCommand,
    requestId?: string,
    idempotencyKeyHeader?: string,
    options?: { required?: boolean },
  ): MaybePromise<DispatchAssignmentResult> {
    const resolvedKey =
      idempotencyKeyHeader?.trim() ||
      command.idempotencyKey?.trim() ||
      undefined;

    if (resolvedKey || options?.required) {
      return this._executeAssignDispatchIdempotent(
        command,
        resolvedKey,
        requestId,
        options,
      );
    }

    const dispatchJob = this.requireDispatchJob(command.dispatchJobId);
    const order = this.requireOrder(dispatchJob.orderId);

    return this.createDispatchAssignment(
      dispatchJob,
      order,
      command.vehicleId,
      command.driverId,
      command.sandboxDispatchSnapshot ?? null,
      requestId,
    );
  }

  private async _executeAssignDispatchIdempotent(
    command: AssignDispatchCommand,
    resolvedKey?: string,
    requestId?: string,
    options?: { required?: boolean },
  ): Promise<DispatchAssignmentResult> {
    const dispatchJob = this.requireDispatchJob(command.dispatchJobId);
    const order = this.requireOrder(dispatchJob.orderId);
    const scope = `dispatch:order:${order.orderId}:assign`;
    const idempotencyService = this.getIdempotencyService();

    const result = await idempotencyService.execute<DispatchAssignmentResult>({
      scope,
      idempotencyKey: resolvedKey,
      tenantId: order.tenantId,
      actorId: null,
      requestPath: "/owned-mobility/dispatch/assign",
      required: options?.required ?? false,
      payload: {
        ...command,
        ...(command.idempotencyKey ? { idempotencyKey: resolvedKey } : {}),
      },
      execute: async () => {
        const res = await this.createDispatchAssignment(
          dispatchJob,
          order,
          command.vehicleId,
          command.driverId,
          command.sandboxDispatchSnapshot ?? null,
          requestId,
        );
        return {
          data: res,
          statusCode: 200,
        };
      },
    });

    return result.data;
  }

  reassignDispatch(
    command: ReassignDispatchCommand,
    requestId?: string,
    idempotencyKeyHeader?: string,
    options?: { required?: boolean },
  ): MaybePromise<DispatchAssignmentResult> {
    const resolvedKey =
      idempotencyKeyHeader?.trim() ||
      command.idempotencyKey?.trim() ||
      undefined;

    if (resolvedKey || options?.required) {
      return this._executeReassignDispatchIdempotent(
        command,
        resolvedKey,
        requestId,
        options,
      );
    }

    const dispatchJob = this.requireDispatchJob(command.dispatchJobId);
    const order = this.requireOrder(dispatchJob.orderId);

    return this._executeReassignDispatch(
      dispatchJob,
      order,
      command,
      requestId,
    );
  }

  private async _executeReassignDispatchIdempotent(
    command: ReassignDispatchCommand,
    resolvedKey?: string,
    requestId?: string,
    options?: { required?: boolean },
  ): Promise<DispatchAssignmentResult> {
    const dispatchJob = this.requireDispatchJob(command.dispatchJobId);
    const order = this.requireOrder(dispatchJob.orderId);
    const scope = `dispatch:order:${order.orderId}:assign`;
    const idempotencyService = this.getIdempotencyService();

    const result = await idempotencyService.execute<DispatchAssignmentResult>({
      scope,
      idempotencyKey: resolvedKey,
      tenantId: order.tenantId,
      actorId: null,
      requestPath: "/owned-mobility/dispatch/reassign",
      required: options?.required ?? false,
      payload: {
        ...command,
        ...(command.idempotencyKey ? { idempotencyKey: resolvedKey } : {}),
      },
      execute: async () => {
        const res = await this._executeReassignDispatch(
          dispatchJob,
          order,
          command,
          requestId,
        );
        return {
          data: res,
          statusCode: 200,
        };
      },
    });

    return result.data;
  }

  private _executeReassignDispatch(
    dispatchJob: DispatchJobRecord,
    order: OwnedOrderRecord,
    command: ReassignDispatchCommand,
    requestId?: string,
  ): MaybePromise<DispatchAssignmentResult> {
    if (!command.reasonCode?.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "REASSIGN_REASON_REQUIRED",
        "Reassign reason is required.",
      );
    }

    const activeAssignment = this.dispatchAssignments.find(
      (assignment) =>
        assignment.dispatchJobId === dispatchJob.dispatchJobId &&
        ["assigned", "accepted"].includes(assignment.status),
    );

    if (!activeAssignment) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ACTIVE_ASSIGNMENT_REQUIRED",
        "Reassign requires an active dispatch assignment.",
        {
          dispatchJobId: dispatchJob.dispatchJobId,
        },
      );
    }

    const activeTask = this.driverTasks.find(
      (task) =>
        task.assignmentId === activeAssignment.assignmentId &&
        !["completed", "cancelled", "rejected"].includes(task.status),
    );
    const now = new Date().toISOString();
    const reassignAttemptSequence = this.nextAttemptSequence(
      dispatchJob.dispatchJobId,
    );
    const dispatchAttempt: DispatchAttemptRecord = {
      attemptId: randomUUID(),
      dispatchJobId: dispatchJob.dispatchJobId,
      orderId: order.orderId,
      sequence: reassignAttemptSequence,
      outcome: "reassigned",
      reasonCode: command.reasonCode,
      createdAt: now,
    };
    const traceLog = this.buildTraceLog(order.orderId, "dispatch.reassigned", {
      dispatchJobId: dispatchJob.dispatchJobId,
      previousAssignmentId: activeAssignment.assignmentId,
      previousTaskId: activeTask?.taskId ?? null,
      previousVehicleId: activeAssignment.vehicleId,
      previousDriverId: activeAssignment.driverId,
      nextVehicleId: command.vehicleId,
      nextDriverId: command.driverId,
      reasonCode: command.reasonCode,
      reasonNote: command.reasonNote ?? null,
    });

    return this.afterMaybePromise(
      this.createDispatchAssignment(
        dispatchJob,
        order,
        command.vehicleId,
        command.driverId,
        null,
        requestId,
        {
          dispatchAttemptSequence: reassignAttemptSequence + 1,
          previousAssignmentId: activeAssignment.assignmentId,
        },
      ),
      (result) => {
        activeAssignment.status = "cancelled";
        activeAssignment.updatedAt = now;
        if (activeTask) {
          activeTask.status = "cancelled";
          activeTask.completedAt = now;
        }

        this.dispatchAttempts = [dispatchAttempt, ...this.dispatchAttempts];
        this.dispatchTraceLogs = [traceLog, ...this.dispatchTraceLogs];

        this.persistChanges(
          {
            dispatchAssignments: [activeAssignment],
            ...(activeTask ? { driverTasks: [activeTask] } : {}),
            dispatchAttempts: [dispatchAttempt],
            dispatchTraceLogs: [traceLog],
          },
          "reassign_dispatch",
        );
        this.recordAudit(
          {
            actorId: null,
            actorType: "ops_user",
            tenantId: order.tenantId,
            moduleName: "dispatch",
            actionName: "reassign_dispatch",
            resourceType: "dispatch_assignment",
            resourceId: activeAssignment.assignmentId,
            oldValuesSummary: {
              vehicleId: activeAssignment.vehicleId,
              driverId: activeAssignment.driverId,
            },
            newValuesSummary: {
              dispatchJobId: dispatchJob.dispatchJobId,
              vehicleId: command.vehicleId,
              driverId: command.driverId,
              reasonCode: command.reasonCode,
              reasonNote: command.reasonNote ?? null,
            },
          },
          requestId,
        );

        if (activeTask) {
          this.ownedMobilityTaskEventsService.publishTaskCancelled(
            activeTask,
            order,
            requestId,
          );
        }

        return result;
      },
    );
  }

  /** SD §7.6: shared completion/rejection/cancellation/replacement fence. */
  private isReconciledAssignmentTask(
    assignment: DispatchAssignmentRecord,
    task: DriverTaskRecord | null,
  ): task is DriverTaskRecord {
    return !!(
      task &&
      ["assigned", "accepted"].includes(assignment.status) &&
      task.taskId === assignment.taskId &&
      task.assignmentId === assignment.assignmentId &&
      task.orderId === assignment.orderId &&
      task.dispatchJobId === assignment.dispatchJobId &&
      task.driverId === assignment.driverId &&
      task.vehicleId === assignment.vehicleId &&
      DRIVER_TASK_TRANSITIONS[task.status]?.includes("cancelled") &&
      (assignment.status === "assigned") ===
        (task.status === "pending_acceptance")
    );
  }

  /**
   * SD §7.6: atomically close one dispatch assignment (and its driver task,
   * if still open) that a reassign/redispatch is superseding -- lock, verify
   * it is still in an open (`assigned`/`accepted`) state, persist the
   * cancellation, and release its shared reservation, all inside the
   * caller's transaction. Returns `null` if the assignment was already
   * terminal by the time this ran (raced closed by an accept, a driver
   * reject/cancel, or a confirmed timeout); callers must treat that as a
   * stale-state conflict rather than silently proceeding, since it means
   * whatever in-memory snapshot triggered this close no longer matches the
   * authoritative row.
   */
  private async closeSupersededDispatchAssignment(
    tx: OwnedMobilityQueryExecutor,
    assignmentId: string,
    now: string,
    allowedStatuses: readonly DispatchAssignmentRecord["status"][] = [
      "assigned",
      "accepted",
    ],
    requireExpiredPendingOffer = false,
  ): Promise<{
    assignment: DispatchAssignmentRecord;
    task: DriverTaskRecord | null;
  } | null> {
    const locked =
      await this.ownedMobilityRepository!.lockDispatchAssignmentForUpdate(
        tx,
        assignmentId,
      );
    if (!locked || !allowedStatuses.includes(locked.status)) {
      return null;
    }
    const closedAssignment: DispatchAssignmentRecord = {
      ...locked,
      status: "cancelled",
      updatedAt: now,
    };
    // An active assignment alone cannot authorize releasing shared supply.
    // Missing or inconsistent task state must retain capacity for reconciliation.
    if (!locked.taskId) {
      return null;
    }
    const lockedTask =
      await this.ownedMobilityRepository!.lockDriverTaskForUpdate(
        tx,
        locked.taskId,
      );
    if (!this.isReconciledAssignmentTask(locked, lockedTask)) {
      return null;
    }
    const closedTask: DriverTaskRecord = {
      ...lockedTask,
      status: "cancelled",
      completedAt: now,
    };
    if (requireExpiredPendingOffer) {
      const deadline = Date.parse(locked.acceptanceDeadline ?? "");
      // Unknown deadlines and inconsistent tasks retain capacity for reconciliation.
      if (
        !Number.isFinite(deadline) ||
        Date.now() < deadline ||
        lockedTask.status !== "pending_acceptance"
      ) {
        return null;
      }
    }
    await this.ownedMobilityRepository!.persistOrderWorkflow(tx, {
      dispatchAssignments: [closedAssignment],
      ...(closedTask ? { driverTasks: [closedTask] } : {}),
    });
    await this.ownedMobilityRepository!.releaseDispatchResourceReservations(
      assignmentId,
      tx,
    );
    return { assignment: closedAssignment, task: closedTask };
  }

  createDispatchAssignment(
    dispatchJob: DispatchJobRecord,
    order: OwnedOrderRecord,
    vehicleId: string,
    driverId: string,
    sandboxDispatchSnapshot?: AssignDispatchCommand["sandboxDispatchSnapshot"],
    requestId?: string,
    options?: CreateDispatchAssignmentOptions,
  ): MaybePromise<DispatchAssignmentResult> {
    const autonomousOffer =
      !!options?.dispatchAttemptSequence && !options.previousAssignmentId;
    const guard = autonomousOffer
      ? this.dispatchGuard(order, dispatchJob)
      : undefined;
    guard?.();
    if (this.ownedMobilityRepository?.isEnabled()) {
      // Legacy creation/matching entry points return before their writes finish.
      // Drain those writes before taking locks so they cannot race this snapshot.
      return Promise.all([...this.pendingWorkflowWrites]).then(() =>
        this.ownedMobilityRepository!.withTransaction(async (tx) => {
          // All assignment writers take assignment -> task -> job -> order
          // before any upsert, matching cancellation and completion.
          const current =
            await this.ownedMobilityRepository!.loadOrderCancellationForUpdate(
              tx,
              order.orderId,
              { includeAttemptSequences: autonomousOffer },
            );
          guard?.(current);
          if (
            (current.assignment?.assignmentId ?? null) !==
            (options?.previousAssignmentId ?? null)
          ) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "SUPERSEDED_ASSIGNMENT_ALREADY_CLOSED",
              "The active assignment changed before dispatch acquired its locks.",
              { orderId: order.orderId },
            );
          }
          const currentJob = current.dispatchJobs.find(
            (job) => job.dispatchJobId === dispatchJob.dispatchJobId,
          );
          if (
            !currentJob ||
            ["cancelled", "completed"].includes(current.order.status)
          ) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "DISPATCH_JOB_NOT_ASSIGNABLE",
              "The dispatch job is no longer active.",
            );
          }
          order = current.order;
          dispatchJob = currentJob;
          const preparedVehicleForms = await this.prepareDispatchEligibility(
            order,
            [vehicleId],
            tx,
          );
          if (
            order.runtimeProfileCode === "multi_taxi_direct" &&
            order.operatingAuthorizationId
          ) {
            const authorized =
              await this.ownedMobilityRepository!.isActiveMultiTaxiAuthorizedVehicle(
                tx,
                order.operatingAuthorizationId,
                vehicleId,
              );
            if (!authorized) {
              throw new ApiRequestError(
                HttpStatus.CONFLICT,
                "MULTI_TAXI_VEHICLE_NOT_AUTHORIZED",
                "The vehicle is not active on the order operating authorization.",
                {
                  authorizationId: order.operatingAuthorizationId,
                  vehicleId,
                },
              );
            }
          }
          const ratingSummary =
            order.runtimeProfileCode === "multi_taxi_direct"
              ? await this.ownedMobilityRepository!.getOrInitializeDriverRatingSummary(
                  tx,
                  driverId,
                  new Date().toISOString(),
                )
              : null;
          const bundle = await this.buildDispatchAssignmentBundle(
            dispatchJob,
            order,
            vehicleId,
            driverId,
            sandboxDispatchSnapshot,
            options,
            ratingSummary,
          );
          if (
            order.runtimeProfileCode === "business_dispatch" &&
            current.referralPassengerSubjectRef
          ) {
            const assignmentVersion = current.assignmentVersion + 1;
            bundle.consumerNotificationOutbox = {
              outboxId: `referral-assignment:${bundle.assignment.assignmentId}`,
              orderId: order.orderId,
              passengerSubjectRef: current.referralPassengerSubjectRef,
              eventType:
                assignmentVersion === 1
                  ? "assignment_disclosure_ready"
                  : "assignment_replaced",
              assignmentVersion,
              payload: {},
              status: "pending",
              attemptCount: 0,
              nextAttemptAt: bundle.assignment.createdAt,
              createdAt: bundle.assignment.createdAt,
              deliveredAt: null,
            };
          }
          await this.regulatoryRegistryService.assertCurrentMatchingSuppressionClear(
            driverId,
            tx,
            this.resolveOrderMatchingSuppressionTarget(bundle.order),
          );
          await this.assertAssignmentEligibilityRecheck(
            bundle.order,
            dispatchJob.dispatchJobId,
            vehicleId,
            driverId,
            preparedVehicleForms,
          );
          await this.assertSandboxDispatchGate(
            bundle.order,
            dispatchJob.dispatchJobId,
            vehicleId,
            driverId,
            sandboxDispatchSnapshot,
            requestId,
          );
          await this.recheckOfferRadius(bundle, tx);
          if (bundle.assignment.assignmentVersion) {
            // Autonomous offer rounds start at 1. The job history already
            // includes candidate selection and may include prior timeouts.
            bundle.dispatchAttempt.sequence =
              (current.lastAttemptSequences?.get(dispatchJob.dispatchJobId) ??
                0) + 1;
          }
          // SD §7.6: the new assignment row must exist before it can be
          // referenced by `dispatch_resource_reservations.assignment_id`,
          // which is an immediate (non-deferrable) FK against
          // `phase1_dispatch_assignments` (V0087) -- reserving with the new,
          // not-yet-inserted assignment id first would always roll back with
          // a 23503. Insert first, then reserve, in the same transaction.
          await this.ownedMobilityRepository!.persistOrderWorkflow(tx, {
            orders: [this.cloneOrder(bundle.order)],
            dispatchJobs: [{ ...bundle.dispatchJob }],
            dispatchAssignments: [{ ...bundle.assignment }],
            driverTasks: [this.cloneTask(bundle.task)],
            dispatchAttempts: [{ ...bundle.dispatchAttempt }],
            dispatchTraceLogs: bundle.traceLogs.map((traceLog) =>
              this.cloneTraceLog(traceLog),
            ),
            ...(bundle.passengerDisclosureSnapshot
              ? {
                  passengerDisclosureSnapshots: [
                    this.clonePassengerDisclosureSnapshot(
                      bundle.passengerDisclosureSnapshot,
                    ),
                  ],
                }
              : {}),
            ...(bundle.consumerNotificationOutbox
              ? {
                  consumerNotificationOutbox: [
                    {
                      ...bundle.consumerNotificationOutbox,
                      payload: {
                        ...bundle.consumerNotificationOutbox.payload,
                      },
                    },
                  ],
                }
              : {}),
          });
          if (options?.previousAssignmentId) {
            // SD §7.6: atomically close the superseded assignment (and its
            // driver task) and release its reservation in the same
            // transaction that takes the new one, so the old occupation
            // never overlaps or gaps with the new one, and a crash between
            // the two writes can never happen. A `null` result means the
            // old assignment was already closed by something else (accept,
            // reject/cancel, or a confirmed timeout) since the caller last
            // observed it -- that snapshot is stale, so this reassign must
            // not proceed as if it still owned that offer.
            const closedPrevious = await this.closeSupersededDispatchAssignment(
              tx,
              options.previousAssignmentId,
              new Date().toISOString(),
            );
            if (!closedPrevious) {
              throw new ApiRequestError(
                HttpStatus.CONFLICT,
                "SUPERSEDED_ASSIGNMENT_ALREADY_CLOSED",
                "The assignment being replaced was already closed by another operation.",
                {
                  assignmentId: options.previousAssignmentId,
                },
              );
            }
          }
          try {
            await this.ownedMobilityRepository!.reserveDispatchResources(tx, {
              orderId: bundle.order.orderId,
              assignmentId: bundle.assignment.assignmentId,
              driverId,
              vehicleId,
              expiresAt: null,
            });
          } catch (error) {
            if (
              error instanceof DispatchResourceReservationConflictError ||
              (error as { name?: string })?.name ===
                "DispatchResourceReservationConflictError"
            ) {
              const conflict =
                error as DispatchResourceReservationConflictError;
              throw new ApiRequestError(
                HttpStatus.CONFLICT,
                "DISPATCH_RESOURCE_RESERVATION_CONFLICT",
                `The ${conflict.resourceType} is already held or occupied by another dispatch assignment.`,
                {
                  resourceType: conflict.resourceType,
                  resourceId: conflict.resourceId,
                },
              );
            }
            throw error;
          }
          return bundle;
        }).then(async (bundle) => {
          // The transaction above has committed, so push before any later
          // step: if one throws, the driver still holds this offer and no
          // retry will announce it. A push failure never changes the result.
          this.dispatchTaskOfferPush(bundle, requestId);
          await this.resolveSuccessfulFareQuoteAnomalies(bundle);
          guard?.();
          return this.applyDispatchAssignmentBundle(bundle, requestId, false);
        }),
      );
    }

    const eligibilityRecheckResult = this.afterMaybePromise(
      this.prepareDispatchEligibility(order, [vehicleId]),
      (preparedVehicleForms) =>
        this.afterMaybePromise(
          this.regulatoryRegistryService.assertCurrentMatchingSuppressionClear(
            driverId,
            undefined,
            this.resolveOrderMatchingSuppressionTarget(order),
          ),
          () =>
            this.assertAssignmentEligibilityRecheck(
              order,
              dispatchJob.dispatchJobId,
              vehicleId,
              driverId,
              preparedVehicleForms,
            ),
        ),
    );
    return this.afterMaybePromise(eligibilityRecheckResult, () => {
      const sandboxGateResult = this.assertSandboxDispatchGate(
        order,
        dispatchJob.dispatchJobId,
        vehicleId,
        driverId,
        sandboxDispatchSnapshot,
        requestId,
      );
      return this.afterMaybePromise(sandboxGateResult, () =>
        this.afterMaybePromise(
          this.buildDispatchAssignmentBundle(
            dispatchJob,
            order,
            vehicleId,
            driverId,
            sandboxDispatchSnapshot,
            options,
          ),
          (bundle) =>
            this.afterMaybePromise(
              this.resolveSuccessfulFareQuoteAnomalies(bundle),
              () =>
                this.afterMaybePromise(this.recheckOfferRadius(bundle), () => {
                  guard?.();
                  return this.applyDispatchAssignmentBundle(bundle, requestId);
                }),
            ),
        ),
      );
    });
  }

  /**
   * SD §7.6: Losing-transaction rollback in non-DB mode.
   * Reverts mutations created by applyDispatchAssignmentBundle when an assignment fails or conflicts.
   */
  rollbackDispatchAssignmentInMem(
    assignmentId: string,
    previousOrderSnapshot?: OwnedOrderRecord,
    previousJobSnapshot?: DispatchJobRecord,
  ): void {
    const assignment = this.dispatchAssignments.find(
      (a) => a.assignmentId === assignmentId,
    );
    if (!assignment) {
      return;
    }
    this.dispatchAssignments = this.dispatchAssignments.filter(
      (a) => a.assignmentId !== assignmentId,
    );
    this.driverTasks = this.driverTasks.filter(
      (t) => t.assignmentId !== assignmentId,
    );
    this.dispatchTraceLogs = this.dispatchTraceLogs.filter(
      (log) =>
        (log.details as Record<string, unknown> | undefined)?.assignmentId !==
        assignmentId,
    );
    this.passengerDisclosureSnapshots =
      this.passengerDisclosureSnapshots.filter(
        (snapshot) => snapshot.assignmentId !== assignmentId,
      );
    this.consumerNotificationOutbox = this.consumerNotificationOutbox.filter(
      (record) =>
        (record.payload as Record<string, unknown>)?.assignmentId !==
        assignmentId,
    );

    if (previousOrderSnapshot) {
      this.orders = [
        this.cloneOrder(previousOrderSnapshot),
        ...this.orders.filter(
          (o) => o.orderId !== previousOrderSnapshot.orderId,
        ),
      ];
    }
    if (previousJobSnapshot) {
      this.dispatchJobs = [
        { ...previousJobSnapshot },
        ...this.dispatchJobs.filter(
          (j) => j.dispatchJobId !== previousJobSnapshot.dispatchJobId,
        ),
      ];
    }
  }

  async cancelOwnedOrder(
    orderId: string,
    command: CancelOwnedOrderCommand,
    requestId?: string,
    options?: {
      cancellationPolicy?: "account_passenger";
      systemBypassCancelableCheck?: boolean;
    },
  ): Promise<OwnedOrderRecord>;
  /**
   * Variant for a caller that already holds an outer transaction (SD
   * §7.5/VOICE-R03-CONFIRM-TX-DISPATCH-20261210: voice confirmation's
   * `voice.session FOR UPDATE` lock). `verifyAggregatePrecondition` runs
   * against the row this call just locked `FOR UPDATE`, before any
   * cancellation mutation is prepared -- not against a separate, unlocked
   * read taken before the lock, which is a stale-read race (the order can
   * change between that read and this lock). Side effects that must not run
   * until the *outer* transaction durably commits (in-memory projection,
   * quota release, draining `pendingWorkflowWrites`) are returned as
   * `finalize` instead of being applied immediately -- this call only ever
   * reaches a `SAVEPOINT`, never the real `COMMIT`.
   */
  async cancelOwnedOrder(
    orderId: string,
    command: CancelOwnedOrderCommand,
    requestId: string | undefined,
    options: {
      cancellationPolicy?: "account_passenger";
      systemBypassCancelableCheck?: boolean;
      executor: OwnedMobilityQueryExecutor;
      verifyAggregatePrecondition?: (order: OwnedOrderRecord) => void;
    },
  ): Promise<{ order: OwnedOrderRecord; finalize: () => Promise<void> }>;
  async cancelOwnedOrder(
    orderId: string,
    command: CancelOwnedOrderCommand,
    requestId?: string,
    options?: {
      cancellationPolicy?: "account_passenger";
      systemBypassCancelableCheck?: boolean;
      executor?: OwnedMobilityQueryExecutor;
      verifyAggregatePrecondition?: (order: OwnedOrderRecord) => void;
    },
  ): Promise<
    | OwnedOrderRecord
    | { order: OwnedOrderRecord; finalize: () => Promise<void> }
  > {
    const now = new Date().toISOString();
    const executor = options?.executor;
    const prepare = (bundle: {
      order: OwnedOrderRecord;
      assignmentVersion?: number;
      referralPassengerSubjectRef?: string | null;
      assignment: DispatchAssignmentRecord | null | undefined;
      task: DriverTaskRecord | null;
      dispatchJobs: DispatchJobRecord[];
    }) => {
      const order = this.cloneOrder(bundle.order);
      options?.verifyAggregatePrecondition?.(order);
      if (order.status === "cancelled" || order.status === "completed") {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "ORDER_NOT_CANCELABLE",
          "The order can no longer be cancelled.",
          {
            orderId: order.orderId,
            status: order.status,
          },
        );
      }
      if (options?.cancellationPolicy === "account_passenger") {
        // Account passengers may cancel short-lead multi-taxi reservations
        // before a trip starts. Evaluate that policy on the locked durable
        // row, independently of the reservation cutoff/system compensation.
        if (
          order.runtimeProfileCode !== "multi_taxi_direct" ||
          ["on_trip", "proof_pending"].includes(order.status)
        ) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ORDER_NOT_CANCELABLE",
            "The order can no longer be cancelled.",
            { orderId: order.orderId, status: order.status },
          );
        }
      } else if (!options?.systemBypassCancelableCheck) {
        this.assertOrderCancelable(order);
      }
      const assignment = bundle.assignment ? { ...bundle.assignment } : null;
      const task = bundle.task ? this.cloneTask(bundle.task) : null;
      // The persisted branch prepares from assignment/task rows locked in the
      // same transaction as cancellation and release. Unknown relationships or
      // incoherent states must retain both resources for reconciliation.
      if (
        assignment &&
        (assignment.orderId !== order.orderId ||
          !this.isReconciledAssignmentTask(assignment, task))
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "REDISPATCH_ASSIGNMENT_ALREADY_CLOSED",
          "Active assignment task requires reconciliation",
        );
      }
      if (task) this.assertDriverTaskTransition(task, "cancelled");
      order.status = "cancelled";
      order.cancelledAt = now;
      order.cancelReason = this.normalizeNullableText(command.reason);
      order.updatedAt = now;
      if (assignment) {
        assignment.status = "cancelled";
        assignment.updatedAt = now;
      }
      if (task) task.status = "cancelled";
      const dispatchJobs = bundle.dispatchJobs.map((job) => ({
        ...job,
        status: "closed" as const,
        updatedAt: now,
      }));
      const traceLogs: DispatchTraceLogRecord[] = [];
      if (
        order.dispatchSemantics === "reservation" &&
        ["requested", "redispatch_queue", "exception_hold"].includes(
          order.reservationHoldStatus,
        )
      ) {
        this.transitionReservationHold(order, "released");
        order.reservationHoldExpiresAt = now;
        traceLogs.push(
          this.buildTraceLog(orderId, "reservation.hold.released", {
            reservationHoldId: order.reservationHoldId,
            reason: "order_cancelled",
          }),
        );
      }
      traceLogs.push(
        this.buildTraceLog(orderId, "order.cancelled", {
          reason: order.cancelReason,
        }),
      );
      const consumerNotificationOutbox: ConsumerNotificationOutboxRecord[] = [];
      const isRoutedReferral =
        order.runtimeProfileCode === "business_dispatch" &&
        !!bundle.referralPassengerSubjectRef;
      if (
        order.runtimeProfileCode === "multi_taxi_direct" ||
        isRoutedReferral
      ) {
        const outbox: ConsumerNotificationOutboxRecord = {
          outboxId: isRoutedReferral
            ? `referral-cancelled:${order.orderId}`
            : randomUUID(),
          orderId: order.orderId,
          passengerSubjectRef: isRoutedReferral
            ? bundle.referralPassengerSubjectRef!
            : resolvePassengerSubjectRef(order.passenger),
          eventType: "trip_cancelled",
          assignmentVersion: bundle.assignmentVersion ?? 1,
          payload: {
            cancelReason: "passenger_cancelled",
          },
          status: "pending",
          attemptCount: 0,
          nextAttemptAt: now,
          createdAt: now,
          deliveredAt: null,
        };
        consumerNotificationOutbox.push(outbox);
      }
      return {
        order,
        assignment,
        task,
        dispatchJobs,
        traceLogs,
        consumerNotificationOutbox,
      };
    };
    const repository = this.ownedMobilityRepository;
    if (repository?.isEnabled() && !executor) {
      // Creation/matching can return while their workflow snapshots are still
      // being persisted. Drain them before reading and locking durable state,
      // so cancellation sees the order and no preceding upsert resurrects it.
      // Skipped here when `executor` is set: that means the caller already
      // holds an outer lock (voice.session FOR UPDATE), and awaiting
      // unrelated pending writes while holding it would only hold that lock
      // longer. `verifyAggregatePrecondition` plus the CAS version check
      // below are the staleness guard for that path instead; the drain
      // still happens, deferred into `finalize` after the outer commit.
      await Promise.all([...this.pendingWorkflowWrites]);
    }
    const committed = repository?.isEnabled()
      ? await repository
          .withTransaction(async (tx) => {
            const locked = await repository.loadOrderCancellationForUpdate(
              tx,
              orderId,
            );
            const prepared = prepare(locked);
            // Write the order exactly once. The workflow upsert would otherwise
            // preserve the preview version and bypass the aggregate fence.
            prepared.order.aggregateVersion =
              await repository.updateOrderWithCas(
                tx,
                prepared.order,
                locked.aggregateVersion,
              );
            await repository.persistOrderWorkflow(tx, {
              dispatchJobs: prepared.dispatchJobs,
              dispatchAssignments: prepared.assignment
                ? [prepared.assignment]
                : [],
              driverTasks: prepared.task ? [prepared.task] : [],
              dispatchTraceLogs: prepared.traceLogs,
              consumerNotificationOutbox: prepared.consumerNotificationOutbox,
            });
            if (prepared.assignment) {
              await repository.releaseDispatchResourceReservations(
                prepared.assignment.assignmentId,
                tx,
              );
            }
            let quotaRelease: any = null;
            if (
              this.tenantPartnerService &&
              prepared.order.tenantId &&
              prepared.order.bookingId
            ) {
              if (
                typeof this.tenantPartnerService.prepareTenantQuotaRelease ===
                "function"
              ) {
                quotaRelease =
                  await this.tenantPartnerService.prepareTenantQuotaRelease(
                    tx,
                    {
                      tenantId: prepared.order.tenantId,
                      bookingId: prepared.order.bookingId,
                    },
                  );
              } else if (typeof prepareTenantQuotaRelease === "function") {
                quotaRelease = await prepareTenantQuotaRelease(
                  this.tenantPartnerService,
                  tx,
                  {
                    tenantId: prepared.order.tenantId,
                    bookingId: prepared.order.bookingId,
                  },
                );
              }
            }
            return { ...prepared, quotaRelease };
          }, executor)
          .catch((error) => {
            // The locked load raises the same conflict when a dispatch or
            // assignment is replaced while this call waits for the order row.
            if (error instanceof OwnedOrderVersionConflictError) {
              throw new ApiRequestError(
                HttpStatus.CONFLICT,
                "ORDER_VERSION_CHANGED",
                "Order version changed before cancellation.",
                { orderId },
              );
            }
            throw error;
          })
      : {
          ...prepare({
            order: this.requireOrder(orderId),
            assignment: this.findLatestActiveAssignment(orderId),
            task: this.findLatestActiveAssignment(orderId)
              ? this.findTaskByAssignmentId(
                  this.findLatestActiveAssignment(orderId)!.assignmentId,
                )
              : null,
            dispatchJobs: this.dispatchJobs.filter(
              (job) => job.orderId === orderId && job.status !== "closed",
            ),
          }),
          quotaRelease: null,
        };
    const {
      order,
      assignment,
      task,
      dispatchJobs,
      traceLogs,
      consumerNotificationOutbox,
    } = committed;
    // Everything from here on is the "commit after" work (SD §7.5): applying
    // the cancellation to in-memory projections, releasing tenant quota, and
    // publishing audit/webhook/task events. When `executor` is set this call
    // only reached a `SAVEPOINT`, not the real `COMMIT` -- the outer
    // transaction (voice confirmation) can still fail and roll all of this
    // back. Run it immediately only when this call owns its own commit;
    // otherwise hand it back as `finalize` for the caller to run once it has
    // confirmed the outer transaction actually committed.
    const runPostCommitWork = async () => {
      if (
        repository?.isEnabled() &&
        committed.quotaRelease &&
        this.tenantPartnerService
      ) {
        if (
          typeof this.tenantPartnerService.applyCommittedQuotaRelease ===
          "function"
        ) {
          this.tenantPartnerService.applyCommittedQuotaRelease(
            committed.quotaRelease,
          );
        } else if (
          typeof this.tenantPartnerService.applyCommittedQuotaConsumption ===
          "function"
        ) {
          this.tenantPartnerService.applyCommittedQuotaConsumption(
            committed.quotaRelease,
          );
        } else if (typeof applyCommittedQuotaRelease === "function") {
          applyCommittedQuotaRelease(
            this.tenantPartnerService,
            committed.quotaRelease,
          );
        }
      } else if (
        !repository?.isEnabled() &&
        this.tenantPartnerService &&
        order.tenantId &&
        order.bookingId
      ) {
        if (
          typeof this.tenantPartnerService.releaseTenantQuota === "function"
        ) {
          await this.tenantPartnerService.releaseTenantQuota({
            tenantId: order.tenantId,
            bookingId: order.bookingId,
          });
        } else if (typeof releaseTenantQuota === "function") {
          await releaseTenantQuota(this.tenantPartnerService, {
            tenantId: order.tenantId,
            bookingId: order.bookingId,
          });
        }
      }
      this.applyAuthoritativeOrder(order);
      if (assignment)
        this.dispatchAssignments = [
          assignment,
          ...this.dispatchAssignments.filter(
            (item) => item.assignmentId !== assignment.assignmentId,
          ),
        ];
      if (task)
        this.driverTasks = [
          task,
          ...this.driverTasks.filter((item) => item.taskId !== task.taskId),
        ];
      for (const job of dispatchJobs)
        this.dispatchJobs = [
          job,
          ...this.dispatchJobs.filter(
            (item) => item.dispatchJobId !== job.dispatchJobId,
          ),
        ];
      this.dispatchTraceLogs = [...traceLogs, ...this.dispatchTraceLogs];
      if (consumerNotificationOutbox?.length) {
        this.consumerNotificationOutbox = [
          ...consumerNotificationOutbox,
          ...this.consumerNotificationOutbox,
        ];
      }
      this.recordAudit(
        {
          actorId: null,
          actorType: "tenant_admin",
          tenantId: order.tenantId,
          moduleName: "order",
          actionName: "cancel_owned_order",
          resourceType: "order",
          resourceId: orderId,
          newValuesSummary: {
            status: order.status,
            reason: order.cancelReason,
          },
        },
        requestId,
      );
      void this.publishTenantOrderWebhook(order, "order.cancelled", now, {
        cancelledAt: order.cancelledAt,
        cancelReason: order.cancelReason,
      });
      if (task) {
        void this.ownedMobilityTaskEventsService.publishTaskCancelled(
          task,
          order,
          requestId,
        );
      }
      void this.publishLatestDispatchJobUpdate(order.orderId, requestId);
    };
    if (!executor) {
      await runPostCommitWork();
      return this.cloneOrder(order);
    }
    return {
      order: this.cloneOrder(order),
      finalize: async () => {
        // Deferred from the pre-transaction drain above for the same reason:
        // it must not run while the caller's outer lock is still held.
        await Promise.all([...this.pendingWorkflowWrites]).catch(
          () => undefined,
        );
        await runPostCommitWork();
      },
    };
  }

  /**
   * Register a forwarded mirror order so that driver tasks created for this
   * order will carry the correct sourcePlatform value.  Called by
   * ForwarderService when an external order is ingested.
   */
  registerForwarderSource(orderId: string, platformCode: string) {
    this.forwarderSourceMap.set(orderId, platformCode);
  }

  /**
   * Cancel driver tasks associated with a forwarder mirror order that reached
   * a terminal state (lost_race, cancelled_by_platform).  Called by
   * ForwarderService when the external platform resolves the race.
   */
  async cancelForwarderTasks(
    mirrorOrderId: string,
    terminalStatus: string,
    requestId?: string,
  ) {
    const repository = this.ownedMobilityRepository;
    // Initialization is best-effort; a failed load (or a second instance's
    // commit) must not make a durable mirror-linked task invisible here.
    // Discovery failures propagate so the terminal event can be retried.
    const candidates = repository?.isEnabled()
      ? (await repository.listDriverTasksForRead(mirrorOrderId)).filter(
          (task) => task.orderId === mirrorOrderId,
        )
      : this.driverTasks.filter((task) => task.orderId === mirrorOrderId);
    const activeTasks = candidates.filter(
      (task) => !["completed", "cancelled", "rejected"].includes(task.status),
    );
    if (
      candidates.length === 0 ||
      (activeTasks.length === 0 &&
        !candidates.some(
          (task) =>
            this.driverTasks.some(
              (cached) =>
                cached.taskId === task.taskId && cached.status !== task.status,
            ) ||
            this.dispatchAssignments.some(
              (cached) =>
                cached.orderId === mirrorOrderId &&
                cached.taskId === task.taskId &&
                ["assigned", "accepted"].includes(cached.status),
            ),
        ))
    )
      return [];

    const now = new Date().toISOString();
    const cancelledTasks: DriverTaskRecord[] = [];
    const cancelledAssignments: DispatchAssignmentRecord[] = [];
    const observedTasks: DriverTaskRecord[] = [];
    const observedAssignments: DispatchAssignmentRecord[] = [];
    const traceLogs: DispatchTraceLogRecord[] = [];
    const recordCancellation = (task: DriverTaskRecord) => {
      const closed: DriverTaskRecord = {
        ...this.cloneTask(task),
        status: "cancelled",
        completedAt: now,
      };
      cancelledTasks.push(closed);
      traceLogs.push(
        this.buildTraceLog(mirrorOrderId, "forwarder.terminal_state", {
          terminalStatus,
          taskId: task.taskId,
          driverId: task.driverId,
        }),
      );
    };

    // Mirror ingest currently creates only virtual tasks. For any synthetic
    // mirror-linked owned rows, use the durable assignment -> task lock order
    // before deciding whether to cancel or release. A stale projection (or
    // an ACK lost after COMMIT) must not upsert a terminal row or add a trace.
    if (repository?.isEnabled()) {
      await repository.withTransaction(async (tx) => {
        for (const candidate of [...candidates].sort(
          (a, b) =>
            a.assignmentId.localeCompare(b.assignmentId) ||
            a.taskId.localeCompare(b.taskId),
        )) {
          const assignment = candidate.assignmentId
            ? await repository.lockDispatchAssignmentForUpdate(
                tx,
                candidate.assignmentId,
              )
            : null;
          const task = await repository.lockDriverTaskForUpdate(
            tx,
            candidate.taskId,
          );
          if (
            !task ||
            task.orderId !== mirrorOrderId ||
            task.assignmentId !== candidate.assignmentId
          ) {
            continue;
          }
          // A foreign or incoherent assignment cannot authorize any change
          // to that assignment. Its status must not prevent closing our task.
          const ownAssignment =
            assignment?.orderId === mirrorOrderId &&
            assignment.taskId === task.taskId
              ? assignment
              : null;
          observedTasks.push(task);
          if (ownAssignment) observedAssignments.push(ownAssignment);
          if (!DRIVER_TASK_TRANSITIONS[task.status]?.includes("cancelled")) {
            continue;
          }
          // Incoherent assignment/task pairs cannot authorize capacity release.
          // The task itself may still be cancelled without touching the
          // assignment; its reservation remains held for reconciliation.
          if (
            ownAssignment &&
            this.isReconciledAssignmentTask(ownAssignment, task)
          ) {
            cancelledAssignments.push({
              ...ownAssignment,
              status: "cancelled",
              updatedAt: now,
            });
          }
          recordCancellation(task);
        }
        if (cancelledTasks.length) {
          await repository.persistOrderWorkflow(tx, {
            dispatchAssignments: cancelledAssignments,
            driverTasks: cancelledTasks,
            dispatchTraceLogs: traceLogs,
          });
          for (const assignment of cancelledAssignments) {
            await repository.releaseDispatchResourceReservations(
              assignment.assignmentId,
              tx,
            );
          }
        }
      });
    } else {
      for (const task of activeTasks) {
        const assignment = this.dispatchAssignments.find(
          (candidate) =>
            candidate.assignmentId === task.assignmentId &&
            candidate.orderId === mirrorOrderId &&
            this.isReconciledAssignmentTask(candidate, task),
        );
        if (assignment) {
          cancelledAssignments.push({
            ...assignment,
            status: "cancelled",
            updatedAt: now,
          });
        }
        recordCancellation(task);
      }
    }
    // Reconcile only records verified under the transaction locks, and only
    // after COMMIT succeeds. A lost ACK is repaired on the next invocation;
    // a rollback leaves the local projection unchanged.
    const refreshedTasks = repository?.isEnabled()
      ? [...observedTasks, ...cancelledTasks]
      : cancelledTasks;
    const refreshedAssignments = repository?.isEnabled()
      ? [...observedAssignments, ...cancelledAssignments]
      : cancelledAssignments;
    for (const task of refreshedTasks) {
      this.driverTasks = [
        ...this.driverTasks.filter((cached) => cached.taskId !== task.taskId),
        this.cloneTask(task),
      ];
    }
    for (const assignment of refreshedAssignments) {
      this.dispatchAssignments = [
        ...this.dispatchAssignments.filter(
          (cached) => cached.assignmentId !== assignment.assignmentId,
        ),
        { ...assignment },
      ];
    }
    if (!cancelledTasks.length) return [];
    this.dispatchTraceLogs = [
      ...traceLogs.reverse(),
      ...this.dispatchTraceLogs,
    ];
    this.recordAudit(
      {
        actorId: null,
        actorType: "system",
        tenantId: null,
        moduleName: "forwarder",
        actionName: "cancel_forwarder_tasks",
        resourceType: "driver_task",
        resourceId: mirrorOrderId,
        newValuesSummary: {
          terminalStatus,
          cancelledTaskIds: cancelledTasks.map((t) => t.taskId),
        },
      },
      requestId,
    );

    // Notify each cancelled driver task through the event stream
    for (const task of cancelledTasks) {
      const order = this.orders.find((o) => o.orderId === mirrorOrderId);
      if (order) {
        this.ownedMobilityTaskEventsService.publishTaskCancelled(
          task,
          order,
          requestId,
        );
      }
    }

    return cancelledTasks.map((t) => this.cloneTask(t));
  }

  setProfileQueuePolicy(
    runtimeProfileCode: RuntimeProfileCode,
    allowedQueueModes: DispatchQueueMode[],
  ) {
    if (runtimeProfileCode === "multi_taxi_direct") {
      const isOnlyVirtual =
        allowedQueueModes.length === 1 &&
        allowedQueueModes[0] === "virtual_matching";
      if (!isOnlyVirtual) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "MULTI_TAXI_QUEUE_MODE_FORBIDDEN",
          "Multi-taxi direct may use virtual matching but may not use physical-rank or taxi-stand queues.",
          {
            runtimeProfileCode,
            allowedQueueModes,
          },
        );
      }
    }
    this.profileQueuePolicies.set(
      runtimeProfileCode,
      new Set(allowedQueueModes),
    );
  }

  getProfileQueuePolicy(
    runtimeProfileCode: RuntimeProfileCode,
  ): DispatchQueueMode[] {
    const policy = this.profileQueuePolicies.get(runtimeProfileCode);
    return policy ? Array.from(policy) : [];
  }

  async listQueueEntries(): Promise<DispatchQueueEntryReadRecord[]> {
    if (this.ownedMobilityRepository?.isEnabled()) {
      const traces = await this.ownedMobilityRepository.loadQueueTraceLogs();
      this.queueEntries = this.rebuildQueueEntriesFromTraceLogs(traces);
    }
    const registry = await this.prepareQueueRegistryProjection();
    return Promise.all(
      this.queueEntries.map(async (entry) => {
        const record = this.buildQueueEntryReadRecord(entry, registry);
        if (
          entry.status === "checked_in" &&
          record.eligibility.decision === "eligible"
        ) {
          try {
            await this.assertQueuePresence(entry.vehicleId, registry);
          } catch (error) {
            record.eligibility = {
              decision: "denied",
              reasonCode: this.resolveQueueEligibilityReasonCode(error),
              evaluatedAt: new Date().toISOString(),
            };
          }
        }
        // Keep the committed position/history. A denied row is excluded from
        // effective eligibility without deleting or renumbering historical events.
        return record;
      }),
    );
  }

  async getQueueEntry(
    queueEntryId: string,
  ): Promise<DispatchQueueEntryReadRecord> {
    const normalizedQueueEntryId = queueEntryId.trim();
    const entry = (await this.listQueueEntries()).find(
      (row) => row.queueEntryId === normalizedQueueEntryId,
    );
    if (!entry)
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "QUEUE_ENTRY_NOT_FOUND",
        "Queue entry was not found.",
        { queueEntryId: normalizedQueueEntryId },
      );
    return entry;
  }

  async queueCheckIn(
    command: QueueCheckInCommand,
    requestId?: string,
    runtimeContext?: QueueRuntimeContext,
  ): Promise<QueueEntryRecord> {
    return this.runQueueCommand("check_in", command, requestId, runtimeContext);
  }

  async queueCheckOut(
    command: QueueCheckOutCommand,
    requestId?: string,
    runtimeContext?: QueueRuntimeContext,
  ): Promise<QueueEntryRecord> {
    return this.runQueueCommand(
      "check_out",
      command,
      requestId,
      runtimeContext,
    );
  }

  private async runQueueCommand(
    action: "check_in" | "check_out",
    command: QueueCheckInCommand | QueueCheckOutCommand,
    requestId?: string,
    runtimeContext?: QueueRuntimeContext,
  ): Promise<QueueEntryRecord> {
    const context: QueueRuntimeContext = runtimeContext ?? {
      runtimeProfileCode: "ordinary_taxi",
      queueMode: command.queueMode ?? "physical_rank",
      operatingAuthorizationId: null,
    };
    this.assertNonBlank(command.vehicleId, "vehicleId");
    this.assertNonBlank(command.siteId, "siteId");
    const repository = this.ownedMobilityRepository;
    if (action === "check_in") {
      this.assertQueuePolicy(context);
      const registry = await this.prepareQueueRegistryProjection(
        context.operatingAuthorizationId,
      );
      if (!registry.authorityAvailable)
        throw new ApiRequestError(
          HttpStatus.SERVICE_UNAVAILABLE,
          "QUEUE_ELIGIBILITY_AUTHORITY_UNAVAILABLE",
          "Current queue supply authority is unavailable.",
        );
      this.assertQueueEligibility(command.vehicleId, context, requestId);
      // Read the established dependency authorities before taking the queue
      // transaction's connection/lock. They keep their own current-read scope;
      // no additional connection is awaited while holding this queue transaction's lock.
      await this.assertQueuePresence(command.vehicleId, registry);
    }
    const execute = async (tx?: OwnedMobilityQueryExecutor) => {
      const entries = tx
        ? this.rebuildQueueEntriesFromTraceLogs(
            await repository!.loadQueueTraceLogs(tx, command.siteId),
          )
        : this.queueEntries;
      const existing = entries.find(
        (entry) =>
          entry.vehicleId === command.vehicleId &&
          entry.siteId === command.siteId &&
          (entry.runtimeProfileCode ?? "ordinary_taxi") ===
            context.runtimeProfileCode &&
          (entry.queueMode ?? "physical_rank") === context.queueMode &&
          entry.status === "checked_in",
      );
      if (action === "check_in" && existing)
        return { entry: { ...existing }, trace: null };
      if (action === "check_out" && !existing)
        throw new ApiRequestError(
          HttpStatus.NOT_FOUND,
          "QUEUE_ENTRY_NOT_FOUND",
          "Queue entry was not found.",
          { vehicleId: command.vehicleId, siteId: command.siteId },
        );
      const now = new Date().toISOString();
      const entry: QueueEntryRecord =
        action === "check_out"
          ? { ...existing!, status: "checked_out", checkedOutAt: now }
          : {
              queueEntryId: randomUUID(),
              vehicleId: command.vehicleId,
              siteId: command.siteId,
              ...context,
              status: "checked_in",
              position: this.nextQueuePosition(
                command.siteId,
                context.runtimeProfileCode,
                context.queueMode,
                entries,
              ),
              checkedInAt: now,
              checkedOutAt: null,
            };
      const trace = this.buildTraceLog(
        this.queueTraceOrderId(command.siteId, command.vehicleId),
        action === "check_in" ? "queue.entry.created" : "queue.entry.closed",
        {
          queueEntryId: entry.queueEntryId,
          siteId: entry.siteId,
          vehicleId: entry.vehicleId,
          position: entry.position,
          runtimeProfileCode: entry.runtimeProfileCode,
          queueMode: entry.queueMode,
          operatingAuthorizationId: entry.operatingAuthorizationId,
        },
      );
      trace.createdAt = now;
      if (tx)
        await repository!.persistOrderWorkflow(tx, {
          dispatchTraceLogs: [trace],
        });
      else
        await this.persistChangesRequired(
          { dispatchTraceLogs: [trace] },
          `queue_${action}`,
        );
      return { entry, trace };
    };
    const publish = (committed: Awaited<ReturnType<typeof execute>>) => {
      // Publish only this command's ID delta into the current cache; never
      // replace other contexts with a pre-transaction snapshot.
      this.queueEntries = [
        committed.entry,
        ...this.queueEntries.filter(
          (row) => row.queueEntryId !== committed.entry.queueEntryId,
        ),
      ];
      if (committed.trace) {
        this.dispatchTraceLogs = [committed.trace, ...this.dispatchTraceLogs];
        this.recordAudit(
          {
            actorId: null,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "dispatch",
            actionName: `queue_${action}`,
            resourceType: "queue_entry",
            resourceId: committed.entry.queueEntryId,
            newValuesSummary:
              action === "check_in"
                ? {
                    siteId: committed.entry.siteId,
                    vehicleId: committed.entry.vehicleId,
                    position: committed.entry.position,
                  }
                : {
                    siteId: committed.entry.siteId,
                    vehicleId: committed.entry.vehicleId,
                    status: committed.entry.status,
                  },
          },
          requestId,
        );
      }
      return { ...committed.entry };
    };
    if (repository?.isEnabled())
      return publish(
        await repository.withQueueCommand(
          { siteId: command.siteId, ...context },
          execute,
        ),
      );
    // The supported noDB mode uses the same command decisions and serializes
    // only this instance's requested queue context, including presence awaits.
    const key = JSON.stringify([
      command.siteId,
      context.runtimeProfileCode,
      context.queueMode,
    ]);
    const previous = this.queueCommands.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => execute())
      .then(publish);
    this.queueCommands.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.queueCommands.get(key) === pending)
        this.queueCommands.delete(key);
    }
  }

  private async prepareQueueRegistryProjection(
    operatingAuthorizationId?: string | null,
  ): Promise<QueueRegistryProjection> {
    try {
      await Promise.all([
        this.regulatoryRegistryService.prepareDispatchSupply?.("standard_taxi"),
        operatingAuthorizationId
          ? this.regulatoryRegistryService.prepareOperatingAuthorizationOperator?.(
              operatingAuthorizationId,
            )
          : undefined,
      ]);
      return this.buildQueueRegistryProjection();
    } catch {
      // A failed fresh read must not silently reuse the old cached pair.
      return {
        authorityAvailable: false,
        vehiclesById: new Map(),
        driversById: new Map(),
        pairsByVehicleId: new Map(),
      };
    }
  }

  private async assertQueuePresence(
    vehicleId: string,
    registry: QueueRegistryProjection,
  ) {
    const driverId = registry.pairsByVehicleId.get(vehicleId)?.driverId;
    if (!driverId || !this.platformPresenceService) return;
    const block =
      await this.platformPresenceService.findDispatchBlockingPresence(driverId);
    if (block)
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "VEHICLE_NOT_DISPATCHABLE",
        "The paired driver is not currently available for queue participation.",
        { vehicleId, driverId, platformPresence: block },
      );
  }

  queueCheckInMultiTaxi(
    command: QueueCheckInCommand,
    authorization: MultiTaxiOperatingAuthorizationRecord,
    requestId?: string,
  ) {
    this.regulatoryRegistryService.registerOperatingAuthorizationOperator?.(
      authorization.authorizationId,
      authorization.operatorId,
    );
    return this.queueCheckIn(command, requestId, {
      runtimeProfileCode: "multi_taxi_direct",
      queueMode: command.queueMode ?? "virtual_matching",
      operatingAuthorizationId: authorization.authorizationId,
    });
  }

  queueCheckOutMultiTaxi(
    command: QueueCheckOutCommand,
    authorization: MultiTaxiOperatingAuthorizationRecord,
    requestId?: string,
  ) {
    this.regulatoryRegistryService.registerOperatingAuthorizationOperator?.(
      authorization.authorizationId,
      authorization.operatorId,
    );
    return this.queueCheckOut(command, requestId, {
      runtimeProfileCode: "multi_taxi_direct",
      queueMode: command.queueMode ?? "virtual_matching",
      operatingAuthorizationId: authorization.authorizationId,
    });
  }

  listDriverTasks() {
    return this.driverTasks.map((task) => {
      const clone = this.cloneTask(task);
      if (!clone.sourcePlatform) {
        clone.sourcePlatform =
          this.forwarderSourceMap.get(task.orderId) ?? null;
      }
      return clone;
    });
  }

  async listDriverTasksForRead(orderId?: string) {
    if (!this.ownedMobilityRepository?.isEnabled())
      return this.listDriverTasks().filter(
        (task) => orderId === undefined || task.orderId === orderId,
      );
    const tasks =
      await this.ownedMobilityRepository.listDriverTasksForRead(orderId);
    const orders = new Map(
      (
        await this.listOrdersForRead([
          ...new Set(tasks.map((task) => task.orderId)),
        ])
      ).map((order) => [order.orderId, order]),
    );
    return tasks.map((task) =>
      this.cloneDriverTaskForRead(task, orders.get(task.orderId) ?? null),
    );
  }

  async findDriverTaskForRead(taskId: string) {
    if (!this.ownedMobilityRepository?.isEnabled())
      return this.driverTasks.some((task) => task.taskId === taskId)
        ? this.getDriverTask(taskId)
        : null;
    const task =
      await this.ownedMobilityRepository.findDriverTaskForRead(taskId);
    if (!task) return null;
    const order = await this.ownedMobilityRepository.findOrderById(
      task.orderId,
    );
    return this.cloneDriverTaskForRead(task, order);
  }

  private cloneDriverTaskForRead(
    task: DriverTaskRecord,
    order: OwnedOrderRecord | null,
  ) {
    const clone = this.cloneTask(task, order);
    clone.sourcePlatform ??= this.forwarderSourceMap.get(task.orderId) ?? null;
    return clone;
  }

  async getDriverTaskForRead(taskId: string) {
    const task = await this.findDriverTaskForRead(taskId);
    if (!task)
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "DRIVER_TASK_NOT_FOUND",
        "Driver task was not found.",
      );
    return task;
  }

  getReportingSnapshot(): OwnedMobilityReportingSnapshot {
    return {
      orders: this.listOrders(),
      dispatchJobs: this.dispatchJobs.map((job) => ({ ...job })),
      dispatchAssignments: this.dispatchAssignments.map((assignment) => ({
        ...assignment,
        ...(assignment.serviceSelection
          ? { serviceSelection: { ...assignment.serviceSelection } }
          : {}),
        ...(assignment.bookingRequirements
          ? {
              bookingRequirements: structuredClone(
                assignment.bookingRequirements,
              ),
            }
          : {}),
        ...(assignment.bookingQualification
          ? {
              bookingQualification: structuredClone(
                assignment.bookingQualification,
              ),
            }
          : {}),
      })),
      driverTasks: this.listDriverTasks(),
      dispatchTraceLogs: this.dispatchTraceLogs.map((traceLog) =>
        this.cloneTraceLog(traceLog),
      ),
    };
  }

  streamDriverTaskEvents(driverId: string): Observable<MessageEvent> {
    this.assertNonBlank(driverId, "driverId");
    return this.ownedMobilityTaskEventsService.streamDriverTaskEvents(driverId);
  }

  streamOpsDispatchEvents(): Observable<MessageEvent> {
    return this.opsDispatchEventsService?.streamEvents() ?? EMPTY;
  }

  private publishOrderUpdate(order: OwnedOrderRecord, requestId?: string) {
    this.opsDispatchEventsService?.publishOrderUpdated(
      this.cloneOrder(order),
      requestId,
    );
  }

  private async publishLatestDispatchJobUpdate(
    orderId: string,
    requestId?: string,
  ): Promise<void> {
    const dispatchJob = this.dispatchJobs.find(
      (job) => job.orderId === orderId,
    );
    if (!dispatchJob) {
      return;
    }

    await this.opsDispatchEventsService?.publishDispatchJobUpdated(
      orderId,
      dispatchJob,
      requestId,
    );
  }

  getDriverTask(taskId: string) {
    const task = this.requireTask(taskId);
    const clone = this.cloneTask(task);
    if (!clone.sourcePlatform) {
      clone.sourcePlatform = this.forwarderSourceMap.get(task.orderId) ?? null;
    }
    return clone;
  }

  /**
   * Refuses a task transition the lifecycle does not allow.
   *
   * Five of the eleven places that set `task.status` checked first and six did
   * not, so the same rule held or did not depending on which endpoint the
   * driver's phone happened to call.
   */
  private assertDriverTaskTransition(
    task: { taskId: string; status: DriverTaskStatus },
    next: DriverTaskStatus,
  ) {
    if (task.status === next) {
      return;
    }
    if (!DRIVER_TASK_TRANSITIONS[task.status].includes(next)) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "DRIVER_TASK_TRANSITION_INVALID",
        `A task that is ${task.status} cannot become ${next}.`,
        {
          taskId: task.taskId,
          from: task.status,
          to: next,
          allowed: [...DRIVER_TASK_TRANSITIONS[task.status]],
        },
      );
    }
  }

  async acceptDriverTask(
    taskId: string,
    command: DriverAcceptTaskCommand,
    requestId?: string,
  ) {
    const task = !this.ownedMobilityRepository?.isEnabled()
      ? this.requireTask(taskId)
      : null;
    if (
      task &&
      task.serviceProductCode === "travel_agency_transfer" &&
      task.routeProvided
    ) {
      return this.serializeWaypointCommand(taskId, () =>
        this.applyAcceptDriverTask(taskId, command, requestId),
      );
    }
    return this.applyAcceptDriverTask(taskId, command, requestId);
  }

  private assertCurrentAutomaticOffer(
    offer: AutonomousDispatchOfferResult,
    { task, assignment, order, dispatchJob }: DriverTaskCompletionBundleRecord,
  ) {
    if (
      !this.isOwnedMatching(order) ||
      order.status !== "assigned" ||
      order.dispatchSemantics !== "realtime" ||
      order.timingMode === "scheduled" ||
      order.reservationWindowStart != null ||
      task.sourcePlatform != null ||
      dispatchJob.status !== "assigned" ||
      dispatchJob.orderId !== order.orderId ||
      dispatchJob.dispatchJobId !== offer.dispatchJobId ||
      task.dispatchJobId !== offer.dispatchJobId ||
      order.orderId !== offer.orderId ||
      task.orderId !== order.orderId ||
      task.taskId !== offer.taskId ||
      task.status !== "pending_acceptance" ||
      task.acceptedAt != null ||
      !this.isReconciledAssignmentTask(assignment, task) ||
      assignment.driverId !== offer.driverId ||
      assignment.vehicleId !== offer.vehicleId ||
      assignment.assignmentId !== offer.assignmentId ||
      assignment.status !== "assigned" ||
      assignment.acceptedAt != null ||
      assignment.rejectedAt != null ||
      assignment.rejectReasonCode != null ||
      !(offer.round > 0) ||
      assignment.assignmentVersion !== offer.round ||
      assignment.acceptanceDeadline !== offer.acceptanceDeadline ||
      !(Date.parse(assignment.acceptanceDeadline ?? "") > Date.now())
    )
      throw new ApiRequestError(
        409,
        "AUTO_ACCEPT_INELIGIBLE",
        "Automatic offer is no longer current.",
      );
  }

  private assertLiveOwnedAvailability(
    task: DriverTaskRecord,
    order: OwnedOrderRecord,
    tracking: DriverTrackingStatus,
    shiftId: string,
  ) {
    const { driverId, vehicleId } = task;
    const shift = this.shifts?.getActiveShiftInMemory(driverId);
    const location = this.regulatoryRegistryService
      .listLatestDriverLocations()
      .find((row) => row.driverId === driverId);
    const driver = this.regulatoryRegistryService
      .listDrivers()
      .find((row) => row.driverId === driverId);
    const current = this.driverSettingsService?.getSettings(driverId);
    if (
      !location ||
      !tracking.lastDeviceId ||
      tracking.trackingState !== "available" ||
      tracking.networkType === "offline" ||
      tracking.currentTaskId ||
      (tracking.currentVehicleId && tracking.currentVehicleId !== vehicleId) ||
      tracking.lastHeartbeatRecordedAt !== location.recordedAt ||
      tracking.lastHeartbeatReceivedAt !== location.updatedAt ||
      tracking.currentLocation?.lat !== location.lat ||
      tracking.currentLocation.lng !== location.lng ||
      driver?.workState !== "available" ||
      !driver.dispatchEligible ||
      current?.autoAcceptAllowed?.owned !== true ||
      current.autoAcceptByPlatform?.owned !== true ||
      !withinOwnedDispatchRadius(
        order.pickup,
        { driverId, currentLocation: location },
        current.maxAcceptRadius,
      ) ||
      !driver.deviceBindings.some(
        (binding) =>
          binding.deviceId === tracking.lastDeviceId &&
          binding.status === "active" &&
          !binding.revokedAt &&
          Date.parse(binding.issuedAt) <= Date.parse(location.recordedAt),
      ) ||
      shift?.shiftId !== shiftId ||
      shift.clockedOutAt ||
      (shift.vehicleId && shift.vehicleId !== vehicleId) ||
      !(Date.parse(shift.clockedInAt) <= Date.parse(location.recordedAt)) ||
      !this.platformPresenceService?.isDispatchAvailableInMemory(driverId) ||
      !this.forwarder
    )
      throw new ApiRequestError(
        409,
        "AUTO_ACCEPT_INELIGIBLE",
        "Driver availability changed during acceptance.",
      );
  }

  private async recheckAutomaticAcceptance(
    offer: AutonomousDispatchOfferResult,
    bundle: DriverTaskCompletionBundleRecord,
    tx?: OwnedMobilityQueryExecutor,
  ) {
    this.assertCurrentAutomaticOffer(offer, bundle);
    const { order, task } = bundle;
    const { driverId, vehicleId } = task;
    const deny = () =>
      new ApiRequestError(
        409,
        "AUTO_ACCEPT_INELIGIBLE",
        "Automatic acceptance prerequisites are no longer met.",
      );
    if (!this.driverSettingsService || !this.platformPresenceService)
      throw deny();
    const settings = (
      await this.driverSettingsService.readForDispatch([driverId], tx)
    ).get(driverId);
    if (
      settings?.autoAcceptAllowed?.owned !== true ||
      settings.autoAcceptByPlatform?.owned !== true
    )
      throw deny();
    await this.regulatoryRegistryService.prepareDispatchSupply(
      order.serviceBucket,
    );
    const forms = await this.prepareDispatchEligibility(order, [vehicleId], tx);
    this.assertDispatchComplianceGatesClear(order);
    await this.assertAssignmentEligibilityRecheck(
      order,
      task.dispatchJobId,
      vehicleId,
      driverId,
      forms,
    );
    const candidate = this.listEligibleDispatchCandidates(order).find(
      (pair) => pair.driverId === driverId && pair.vehicleId === vehicleId,
    );
    if (!candidate) throw deny();
    const location = tx
      ? await lockOwnedAvailability(tx, driverId, vehicleId)
      : candidate.currentLocation;
    if (!location) throw deny();
    if (this.runtimeEligibilityEvaluator && this.vehicleEligibilityService) {
      const eligibility = await this.runtimeEligibilityEvaluator.evaluate({
        orderId: order.orderId,
        dispatchJobId: task.dispatchJobId,
        driverId,
        vehicleId,
        serviceProductCode:
          this.vehicleEligibilityService.resolveServiceProductForOwnedOrder(
            order,
          ),
        currentLocation: location,
        sourcePlatform: null,
        ...(order.bookingRequirements && {
          bookingRequirements: order.bookingRequirements,
        }),
      });
      if (eligibility.decision !== "eligible") throw deny();
    }
    if (
      await this.platformPresenceService.findDispatchBlockingPresence(driverId)
    )
      throw deny();
    if (!tx) {
      if (!this.shifts) throw deny();
      // Presence and the eligibility evaluator may have yielded to a driver
      // action. Read the heartbeat and shift after those asynchronous checks.
      const tracking =
        await this.regulatoryRegistryService.getDriverTrackingStatus(driverId);
      const shifts = await this.shifts.listShifts(driverId);
      const active = shifts.find((shift) => shift.status === "active");
      if (!active) throw deny();
      return { tracking, shiftId: active.shiftId };
    }
    if (
      !withinOwnedDispatchRadius(
        order.pickup,
        { driverId, currentLocation: location },
        settings.maxAcceptRadius,
      )
    )
      throw deny();
    this.assertCurrentAutomaticOffer(offer, bundle);
  }

  private isForwardedMirrorTask(
    task: Pick<DriverTaskRecord, "sourcePlatform" | "orderId">,
  ): boolean {
    const platform = task.sourcePlatform?.trim();
    return Boolean(
      (platform && platform !== "drts") ||
      this.forwarderSourceMap.has(task.orderId),
    );
  }

  private assertOwnedDriverTaskActionAllowed(
    task: Pick<
      DriverTaskRecord,
      "taskId" | "orderId" | "driverId" | "sourcePlatform"
    >,
    action: string,
  ): void {
    if (this.isForwardedMirrorTask(task)) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "ACTION_NOT_AUTHORIZED",
        "Forwarded mirror tasks cannot execute owned-dispatch driver actions.",
        {
          driverId: task.driverId,
          taskId: task.taskId,
          orderId: task.orderId,
          sourcePlatform:
            task.sourcePlatform ??
            this.forwarderSourceMap.get(task.orderId) ??
            null,
          action,
          disabledReasonCode: "FORWARDED_TASK_OWNED_ACTION_FORBIDDEN",
        },
      );
    }
  }

  private assertNoForwardedTrip(occupied: boolean) {
    if (occupied)
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "DRIVER_ALREADY_ACCEPTED",
        "Driver already accepted a forwarded trip.",
      );
  }

  private async applyAcceptDriverTask(
    taskId: string,
    command: DriverAcceptTaskCommand,
    requestId?: string,
  ) {
    const task = this.requireTask(taskId);
    this.assertOwnedDriverTaskActionAllowed(task, "accept");
    const assignment = this.requireAssignment(task.assignmentId);
    const order = this.requireOrder(task.orderId);
    const now = new Date().toISOString();
    const auto =
      command instanceof OwnedAutoAcceptCommand ? command.offer : undefined;
    const acceptanceDetails = auto
      ? {
          automatic: true,
          platform: "owned",
          assignmentId: auto.assignmentId,
          assignmentVersion: auto.round,
          operationKey: `assignment:${auto.assignmentId}:accept`,
        }
      : {};

    if (this.ownedMobilityRepository?.isEnabled()) {
      // SD §7.6: accept must not blind-upsert the in-memory snapshot -- a
      // concurrent timeout/reassign or route edit can have already updated
      // this offer or order since this process last read it. Lock in the
      // shared assignment -> task -> job -> order order when full CAS bundle
      // locking is available, and project only after COMMIT.
      const repository = this.ownedMobilityRepository;
      const useBundleCas =
        typeof repository.loadDriverTaskCompletionBundleForUpdate ===
          "function" && typeof repository.updateOrderWithCas === "function";
      if (auto && !useBundleCas)
        throw new ApiRequestError(
          409,
          "AUTO_ACCEPT_INELIGIBLE",
          "A locked offer bundle is required.",
        );
      const committed = await repository.withTransaction(async (tx) => {
        if (useBundleCas) {
          const missingTask = () =>
            new ApiRequestError(
              HttpStatus.NOT_FOUND,
              "DRIVER_TASK_NOT_FOUND",
              `Driver task ${taskId} was not found.`,
              { taskId },
            );
          let bundle: DriverTaskCompletionBundleRecord | null;
          try {
            bundle = await repository.loadDriverTaskCompletionBundleForUpdate(
              tx,
              taskId,
            );
          } catch (error) {
            if (
              error instanceof ApiRequestError &&
              error.code === "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED" &&
              !(await repository.lockDriverTaskForUpdate(tx, taskId))
            ) {
              throw missingTask();
            }
            throw error;
          }
          if (
            !bundle &&
            !(await repository.lockDriverTaskForUpdate(tx, taskId))
          ) {
            throw missingTask();
          }
          const lockedAssignment = bundle?.assignment;
          if (
            !bundle ||
            !lockedAssignment ||
            lockedAssignment.status !== "assigned"
          ) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
              "This offer is no longer awaiting driver acceptance.",
              {
                assignmentId: assignment.assignmentId,
                status: lockedAssignment?.status ?? null,
              },
            );
          }
          const lockedTask = bundle.task;
          this.assertOwnedDriverTaskActionAllowed(lockedTask, "accept");
          this.assertDriverTaskTransition(lockedTask, "accepted");
          const currentOrder = bundle.order;
          await this.assertDriverAcceptMatchingSuppressionClear(
            lockedTask.driverId,
            taskId,
            currentOrder,
            tx,
            lockedTask.sourcePlatform,
          );
          if (auto) await this.recheckAutomaticAcceptance(auto, bundle, tx);
          else if (this.forwarder)
            this.assertNoForwardedTrip(
              await lockAndCheckForwardedTrip(tx, lockedTask.driverId),
            );
          const updatedTask: DriverTaskRecord = {
            ...lockedTask,
            status: "accepted",
            acceptedAt: command.acceptedAt,
          };
          const updatedAssignment: DispatchAssignmentRecord = {
            ...lockedAssignment,
            status: "accepted",
            acceptedAt: command.acceptedAt,
            updatedAt: now,
          };
          const updatedOrder = this.cloneOrder(currentOrder);
          updatedOrder.status = "driver_accepted";
          updatedOrder.updatedAt = now;
          const traceLog = this.buildTraceLog(
            currentOrder.orderId,
            "driver.accepted",
            {
              taskId,
              assignmentId: lockedAssignment.assignmentId,
              ...acceptanceDetails,
            },
          );
          updatedOrder.aggregateVersion = await repository.updateOrderWithCas(
            tx,
            updatedOrder,
            currentOrder.aggregateVersion ?? 1,
          );
          await repository.persistOrderWorkflow(tx, {
            dispatchAssignments: [updatedAssignment],
            driverTasks: [updatedTask],
            dispatchTraceLogs: [traceLog],
          });
          const occupied = await repository.occupyDispatchResourceReservations(
            lockedAssignment.assignmentId,
            tx,
          );
          if (auto && occupied !== 2)
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "AUTO_ACCEPT_INELIGIBLE",
              "Automatic acceptance requires both driver and vehicle reservations.",
            );
          return {
            updatedTask,
            updatedAssignment,
            updatedOrder,
            traceLog,
            dispatchJob: bundle.dispatchJob,
          };
        }

        const lockedAssignment =
          await repository.lockDispatchAssignmentForUpdate(
            tx,
            assignment.assignmentId,
          );
        if (!lockedAssignment || lockedAssignment.status !== "assigned") {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
            "This offer is no longer awaiting driver acceptance.",
            {
              assignmentId: assignment.assignmentId,
              status: lockedAssignment?.status ?? null,
            },
          );
        }
        const lockedTask = await repository.lockDriverTaskForUpdate(tx, taskId);
        if (!lockedTask) {
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "DRIVER_TASK_NOT_FOUND",
            `Driver task ${taskId} was not found.`,
            { taskId },
          );
        }
        this.assertOwnedDriverTaskActionAllowed(lockedTask, "accept");
        this.assertDriverTaskTransition(lockedTask, "accepted");
        const currentOrder = this.requireOrder(lockedTask.orderId);
        await this.assertDriverAcceptMatchingSuppressionClear(
          lockedTask.driverId,
          taskId,
          currentOrder,
          tx,
          lockedTask.sourcePlatform,
        );

        if (this.forwarder)
          this.assertNoForwardedTrip(
            await lockAndCheckForwardedTrip(tx, lockedTask.driverId),
          );
        const updatedTask: DriverTaskRecord = {
          ...lockedTask,
          status: "accepted",
          acceptedAt: command.acceptedAt,
        };
        const updatedAssignment: DispatchAssignmentRecord = {
          ...lockedAssignment,
          status: "accepted",
          acceptedAt: command.acceptedAt,
          updatedAt: now,
        };
        const updatedOrder: OwnedOrderRecord = {
          ...order,
          ...(order.bookingQualification
            ? {
                bookingQualification: structuredClone(
                  order.bookingQualification,
                ),
              }
            : {}),
          status: "driver_accepted",
          updatedAt: now,
        };
        const traceLog = this.buildTraceLog(order.orderId, "driver.accepted", {
          taskId,
          assignmentId: assignment.assignmentId,
        });

        await repository.persistOrderWorkflow(tx, {
          orders: [updatedOrder],
          dispatchAssignments: [updatedAssignment],
          driverTasks: [updatedTask],
          dispatchTraceLogs: [traceLog],
        });
        await repository.occupyDispatchResourceReservations(
          assignment.assignmentId,
          tx,
        );

        return {
          updatedTask,
          updatedAssignment,
          updatedOrder,
          traceLog,
          dispatchJob: null as DispatchJobRecord | null,
        };
      });

      Object.assign(task, committed.updatedTask);
      Object.assign(assignment, committed.updatedAssignment);
      Object.assign(order, committed.updatedOrder);
      if (committed.dispatchJob) {
        this.applyReplayedDriverTaskCompletionBundle({
          order: committed.updatedOrder,
          task: committed.updatedTask,
          assignment: committed.updatedAssignment,
          dispatchJob: committed.dispatchJob,
        });
      }
      this.dispatchTraceLogs = [committed.traceLog, ...this.dispatchTraceLogs];
    } else {
      const dispatchJob = auto
        ? this.requireDispatchJob(task.dispatchJobId)
        : null;
      const availability =
        auto && dispatchJob
          ? await this.recheckAutomaticAcceptance(auto, {
              task,
              assignment,
              order,
              dispatchJob,
            })
          : null;
      let acceptedHere = false;
      const finalizeInMemoryAccept = () => {
        const latestTask = this.requireTask(taskId);
        const latestAssignment = this.requireAssignment(
          latestTask.assignmentId,
        );
        const latestOrder = this.requireOrder(latestTask.orderId);
        // Suppression and all other asynchronous eligibility reads have
        // finished. Revalidate live authorities and commit without yielding.
        this.assertOwnedDriverTaskActionAllowed(latestTask, "accept");
        if (auto) {
          if (
            !availability ||
            !dispatchJob ||
            latestOrder !== order ||
            latestTask !== task ||
            latestAssignment !== assignment ||
            this.getActiveDispatchJobForOrder(order.orderId) !== dispatchJob ||
            this.getActiveDispatchAssignmentForOrder(order.orderId) !==
              assignment
          )
            throw new ApiRequestError(
              409,
              "AUTO_ACCEPT_INELIGIBLE",
              "The offer changed during acceptance.",
            );
          this.assertLiveOwnedAvailability(
            task,
            order,
            availability.tracking,
            availability.shiftId,
          );
          this.assertCurrentAutomaticOffer(auto, {
            task,
            assignment,
            order,
            dispatchJob,
          });
        }
        this.assertDriverTaskTransition(latestTask, "accepted");
        if (
          latestTask.status === "accepted" &&
          latestAssignment.status === "accepted"
        ) {
          return;
        }
        if (latestAssignment.status !== "assigned") {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
            "This offer is no longer awaiting driver acceptance.",
            {
              assignmentId: latestAssignment.assignmentId,
              status: latestAssignment.status,
            },
          );
        }
        this.assertNoForwardedTrip(
          this.forwarder?.hasForwardedAcceptance(latestTask.driverId) ?? false,
        );
        acceptedHere = true;
        latestTask.status = "accepted";
        latestTask.acceptedAt = command.acceptedAt;
        latestAssignment.status = "accepted";
        latestAssignment.acceptedAt = command.acceptedAt;
        latestAssignment.updatedAt = now;
        latestOrder.status = "driver_accepted";
        latestOrder.updatedAt = now;
        const traceLog = this.appendTrace(
          latestOrder.orderId,
          "driver.accepted",
          {
            taskId,
            assignmentId: latestAssignment.assignmentId,
            ...acceptanceDetails,
          },
        );
        return this.persistChangesRequired(
          {
            orders: [latestOrder],
            dispatchAssignments: [latestAssignment],
            driverTasks: [latestTask],
            dispatchTraceLogs: [traceLog],
          },
          "accept_driver_task",
        );
      };
      const maybeSuppressionPromise = this.afterMaybePromise(
        this.assertDriverAcceptMatchingSuppressionClear(
          task.driverId,
          taskId,
          order,
          undefined,
          task.sourcePlatform,
        ),
        finalizeInMemoryAccept,
      );
      if (
        maybeSuppressionPromise &&
        typeof (maybeSuppressionPromise as PromiseLike<unknown>).then ===
          "function"
      ) {
        await maybeSuppressionPromise;
      }
      if (!acceptedHere) return this.cloneTask(this.requireTask(taskId));
    }
    await this.recordAudit(
      {
        actorId: task.driverId,
        actorType: auto ? "system" : "ops_user",
        tenantId: null,
        moduleName: "driver-task",
        actionName: auto ? "auto_accept_task" : "accept_task",
        resourceType: "driver_task",
        resourceId: taskId,
        newValuesSummary: {
          status: task.status,
          ...acceptanceDetails,
        },
      },
      requestId,
    );
    await this.ownedMobilityTaskEventsService.publishTaskUpdated(
      task,
      order,
      requestId,
    );
    await this.publishLatestDispatchJobUpdate(order.orderId, requestId);
    return this.cloneTask(task);
  }

  async rejectDriverTask(
    taskId: string,
    command: DriverRejectTaskCommand,
    requestId?: string,
  ) {
    const task = this.requireTask(taskId);
    const assignment = this.requireAssignment(task.assignmentId);
    if (this.isAutomaticOwnedOffer(assignment)) {
      if (
        task.status === "rejected" &&
        assignment.status === "rejected" &&
        assignment.rejectReasonCode === command.reasonCode
      )
        return this.getDriverTask(taskId);
      await this.getAutonomousDispatchExecutor().handleDriverReject(
        taskId,
        command,
        requestId ? { requestId } : {},
      );
      return this.getDriverTask(taskId);
    }
    return this.applyDriverRejection(taskId, command, requestId);
  }

  // Only the autonomous executor creates an assignment with a round.
  // Ops manual assignment and reassignment can also use an auto-mode job.
  private isAutomaticOwnedOffer(assignment: DispatchAssignmentRecord) {
    return (
      (assignment.assignmentVersion ?? 0) > 0 &&
      this.isOwnedMatching(this.requireOrder(assignment.orderId))
    );
  }

  // One transition shared by manual rejection and the executor. The executor
  // owns the reject receipt, release and retry, so never re-enter it here.
  async applyDriverRejection(
    taskId: string,
    command: DriverRejectTaskCommand,
    requestId?: string,
  ) {
    if (!command.reasonCode?.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "REJECT_REASON_REQUIRED",
        "Reject reason is required.",
      );
    }
    const task = this.requireTask(taskId);
    this.assertOwnedDriverTaskActionAllowed(task, "reject");
    const assignment = this.requireAssignment(task.assignmentId);
    const order = this.requireOrder(task.orderId);
    const now = new Date().toISOString();
    // Built once so the same attempt row is both persisted and pushed into
    // the in-memory cache -- but only after the lock (below) confirms this
    // reject is actually legal, so a stale/superseded reject never leaves a
    // phantom attempt behind in memory that was never durably persisted.
    const buildDispatchAttempt = (
      targetTask: Pick<DriverTaskRecord, "dispatchJobId">,
      targetOrderId: string,
    ): DispatchAttemptRecord => ({
      attemptId: randomUUID(),
      dispatchJobId: targetTask.dispatchJobId,
      orderId: targetOrderId,
      sequence: this.nextAttemptSequence(targetTask.dispatchJobId),
      outcome: "rejected",
      reasonCode: command.reasonCode,
      createdAt: now,
    });

    if (this.ownedMobilityRepository?.isEnabled()) {
      // SD §7.6: same authoritative-lock requirement as accept, plus the
      // reject and its reservation release must land in the same
      // transaction -- a crash between a separately-committed reject and a
      // separately-committed release would strand a held/occupied
      // reservation with no expiry and no path back to "released".
      // Lock in the shared assignment -> task -> job -> order order when full
      // CAS bundle locking is available so a stale in-memory order snapshot
      // can never overwrite a concurrent booking edit or revive a terminal
      // order.
      const repository = this.ownedMobilityRepository;
      const useBundleCas =
        typeof repository.loadDriverTaskCompletionBundleForUpdate ===
          "function" && typeof repository.updateOrderWithCas === "function";
      const committed = await repository.withTransaction(async (tx) => {
        if (useBundleCas) {
          let bundle: DriverTaskCompletionBundleRecord | null;
          try {
            bundle = await repository.loadDriverTaskCompletionBundleForUpdate(
              tx,
              taskId,
            );
          } catch (error) {
            if (
              !(error instanceof ApiRequestError) ||
              error.code !== "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED"
            ) {
              throw error;
            }
            bundle = null;
          }
          let lockedAssignment = bundle?.assignment;
          if (!bundle) {
            const current = await repository.lockDispatchAssignmentForUpdate(
              tx,
              assignment.assignmentId,
            );
            if (current?.status === "assigned") {
              throw new ApiRequestError(
                HttpStatus.CONFLICT,
                "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
                "Active assignment task requires reconciliation.",
                { taskId },
              );
            }
            lockedAssignment = current ?? undefined;
          }
          if (
            !bundle ||
            !lockedAssignment ||
            lockedAssignment.status !== "assigned"
          ) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
              "This offer is no longer awaiting driver acceptance.",
              {
                assignmentId: assignment.assignmentId,
                status: lockedAssignment?.status ?? null,
              },
            );
          }
          const lockedTask = bundle.task;
          const currentOrder = bundle.order;
          if (
            lockedAssignment.orderId !== order.orderId ||
            lockedAssignment.orderId !== currentOrder.orderId ||
            !this.isReconciledAssignmentTask(lockedAssignment, lockedTask)
          ) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
              "Active assignment task requires reconciliation.",
              { taskId },
            );
          }
          if (["cancelled", "completed"].includes(currentOrder.status)) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
              "This offer is no longer awaiting driver acceptance.",
              {
                assignmentId: lockedAssignment.assignmentId,
                orderId: currentOrder.orderId,
                orderStatus: currentOrder.status,
                status: lockedAssignment.status,
              },
            );
          }
          this.assertOwnedDriverTaskActionAllowed(lockedTask, "reject");
          this.assertDriverTaskTransition(lockedTask, "rejected");

          const updatedTask: DriverTaskRecord = {
            ...this.cloneTask(lockedTask, currentOrder),
            status: "rejected",
          };
          const updatedAssignment: DispatchAssignmentRecord = {
            ...lockedAssignment,
            status: "rejected",
            rejectReasonCode: command.reasonCode,
            rejectedAt: now,
            updatedAt: now,
          };
          const updatedOrder = this.cloneOrder(currentOrder);
          updatedOrder.status = "redispatch_required";
          updatedOrder.updatedAt = now;
          const dispatchAttempt = buildDispatchAttempt(
            lockedTask,
            currentOrder.orderId,
          );
          const traceLog = this.buildTraceLog(
            currentOrder.orderId,
            "driver.rejected",
            {
              taskId,
              reasonCode: command.reasonCode,
              reasonNote: command.reasonNote ?? null,
            },
          );

          updatedOrder.aggregateVersion = await repository.updateOrderWithCas(
            tx,
            updatedOrder,
            currentOrder.aggregateVersion ?? 1,
          );
          await repository.persistOrderWorkflow(tx, {
            dispatchAssignments: [updatedAssignment],
            driverTasks: [updatedTask],
            dispatchAttempts: [dispatchAttempt],
            dispatchTraceLogs: [traceLog],
          });
          // SD §7.6: a valid reject releases the shared reservation so
          // another dispatch attempt can pick up the same driver/vehicle,
          // atomically with the reject write.
          await repository.releaseDispatchResourceReservations(
            lockedAssignment.assignmentId,
            tx,
          );

          return {
            updatedTask,
            updatedAssignment,
            updatedOrder,
            dispatchAttempt,
            traceLog,
            dispatchJob: bundle.dispatchJob,
          };
        }

        const lockedAssignment =
          await repository.lockDispatchAssignmentForUpdate(
            tx,
            assignment.assignmentId,
          );
        if (!lockedAssignment || lockedAssignment.status !== "assigned") {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
            "This offer is no longer awaiting driver acceptance.",
            {
              assignmentId: assignment.assignmentId,
              status: lockedAssignment?.status ?? null,
            },
          );
        }
        const lockedTask = await repository.lockDriverTaskForUpdate(tx, taskId);
        if (
          lockedAssignment.orderId !== order.orderId ||
          !this.isReconciledAssignmentTask(lockedAssignment, lockedTask)
        ) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
            "Active assignment task requires reconciliation.",
            { taskId },
          );
        }
        const lockedOrderRow =
          typeof repository.findOrderForUpdate === "function"
            ? await repository.findOrderForUpdate(tx, lockedAssignment.orderId)
            : { order, aggregateVersion: order.aggregateVersion ?? 1 };
        if (!lockedOrderRow) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
            "Active assignment order requires reconciliation.",
            { taskId, orderId: lockedAssignment.orderId },
          );
        }
        const currentOrder = lockedOrderRow.order;
        if (["cancelled", "completed"].includes(currentOrder.status)) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
            "This offer is no longer awaiting driver acceptance.",
            {
              assignmentId: lockedAssignment.assignmentId,
              orderId: currentOrder.orderId,
              orderStatus: currentOrder.status,
              status: lockedAssignment.status,
            },
          );
        }
        this.assertOwnedDriverTaskActionAllowed(lockedTask, "reject");
        this.assertDriverTaskTransition(lockedTask, "rejected");

        const updatedTask: DriverTaskRecord = {
          ...this.cloneTask(lockedTask, currentOrder),
          status: "rejected",
        };
        const updatedAssignment: DispatchAssignmentRecord = {
          ...lockedAssignment,
          status: "rejected",
          rejectReasonCode: command.reasonCode,
          rejectedAt: now,
          updatedAt: now,
        };
        const updatedOrder = this.cloneOrder(currentOrder);
        updatedOrder.status = "redispatch_required";
        updatedOrder.updatedAt = now;
        const dispatchAttempt = buildDispatchAttempt(
          lockedTask,
          currentOrder.orderId,
        );
        const traceLog = this.buildTraceLog(
          currentOrder.orderId,
          "driver.rejected",
          {
            taskId,
            reasonCode: command.reasonCode,
            reasonNote: command.reasonNote ?? null,
          },
        );

        if (typeof repository.updateOrderWithCas === "function") {
          updatedOrder.aggregateVersion = await repository.updateOrderWithCas(
            tx,
            updatedOrder,
            lockedOrderRow.aggregateVersion,
          );
          await repository.persistOrderWorkflow(tx, {
            dispatchAssignments: [updatedAssignment],
            driverTasks: [updatedTask],
            dispatchAttempts: [dispatchAttempt],
            dispatchTraceLogs: [traceLog],
          });
        } else {
          await repository.persistOrderWorkflow(tx, {
            orders: [updatedOrder],
            dispatchAssignments: [updatedAssignment],
            driverTasks: [updatedTask],
            dispatchAttempts: [dispatchAttempt],
            dispatchTraceLogs: [traceLog],
          });
        }
        // SD §7.6: a valid reject releases the shared reservation so
        // another dispatch attempt can pick up the same driver/vehicle,
        // atomically with the reject write.
        await repository.releaseDispatchResourceReservations(
          lockedAssignment.assignmentId,
          tx,
        );

        return {
          updatedTask,
          updatedAssignment,
          updatedOrder,
          dispatchAttempt,
          traceLog,
          dispatchJob: null as DispatchJobRecord | null,
        };
      });

      this.dispatchAttempts = [
        committed.dispatchAttempt,
        ...this.dispatchAttempts,
      ];
      Object.assign(task, committed.updatedTask);
      Object.assign(assignment, committed.updatedAssignment);
      Object.assign(order, committed.updatedOrder);
      if (committed.dispatchJob) {
        this.applyReplayedDriverTaskCompletionBundle({
          order: committed.updatedOrder,
          task: committed.updatedTask,
          assignment: committed.updatedAssignment,
          dispatchJob: committed.dispatchJob,
        });
      } else {
        this.applyAuthoritativeOrder(committed.updatedOrder);
      }
      this.dispatchTraceLogs = [committed.traceLog, ...this.dispatchTraceLogs];
    } else {
      this.assertDriverTaskTransition(task, "rejected");
      if (["cancelled", "completed"].includes(order.status)) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "ASSIGNMENT_NOT_AWAITING_ACCEPTANCE",
          "This offer is no longer awaiting driver acceptance.",
          {
            assignmentId: assignment.assignmentId,
            orderId: order.orderId,
            orderStatus: order.status,
            status: assignment.status,
          },
        );
      }
      const dispatchAttempt = buildDispatchAttempt(task, order.orderId);
      this.dispatchAttempts = [dispatchAttempt, ...this.dispatchAttempts];
      task.status = "rejected";
      assignment.status = "rejected";
      assignment.rejectReasonCode = command.reasonCode;
      assignment.rejectedAt = now;
      assignment.updatedAt = now;
      order.status = "redispatch_required";
      order.updatedAt = now;
      const traceLog = this.appendTrace(order.orderId, "driver.rejected", {
        taskId,
        reasonCode: command.reasonCode,
        reasonNote: command.reasonNote ?? null,
      });
      await this.persistChangesRequired(
        {
          orders: [order],
          dispatchAssignments: [assignment],
          driverTasks: [task],
          dispatchAttempts: [dispatchAttempt],
          dispatchTraceLogs: [traceLog],
        },
        "reject_driver_task",
      );
    }
    const latestOrder = this.requireOrder(order.orderId);
    const latestTask = this.requireTask(taskId);
    await this.recordAudit(
      {
        actorId: latestTask.driverId,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "driver-task",
        actionName: "reject_task",
        resourceType: "driver_task",
        resourceId: taskId,
        newValuesSummary: {
          reasonCode: command.reasonCode,
          status: latestTask.status,
        },
      },
      requestId,
    );
    await this.ownedMobilityTaskEventsService.publishTaskUpdated(
      latestTask,
      latestOrder,
      requestId,
    );
    await this.publishLatestDispatchJobUpdate(latestOrder.orderId, requestId);
    return this.cloneTask(latestTask);
  }

  async departDriverTask(
    taskId: string,
    command: DriverDepartTaskCommand,
    requestId?: string,
  ) {
    const task = !this.ownedMobilityRepository?.isEnabled()
      ? this.requireTask(taskId)
      : null;
    if (
      task &&
      task.serviceProductCode === "travel_agency_transfer" &&
      task.routeProvided &&
      command.waypointSequence === undefined
    ) {
      return this.serializeWaypointCommand(taskId, () =>
        this.applyDepartDriverTask(taskId, command, requestId),
      );
    }
    return this.applyDepartDriverTask(taskId, command, requestId);
  }

  private async applyDepartDriverTask(
    taskId: string,
    command: DriverDepartTaskCommand,
    requestId?: string,
  ) {
    if (command.waypointSequence !== undefined) {
      return this.recordOwnedWaypointVisit(
        taskId,
        "depart",
        command.waypointSequence,
        command.departedAt,
        requestId,
      );
    }
    const task = this.requireTask(taskId);
    this.assertOwnedDriverTaskActionAllowed(task, "depart");
    const order = this.requireOrder(task.orderId);
    const repository = this.ownedMobilityRepository;
    if (
      repository?.isEnabled() &&
      typeof repository.loadDriverTaskCompletionBundleForUpdate ===
        "function" &&
      typeof repository.updateOrderWithCas === "function"
    ) {
      const committed = await repository.withTransaction(async (tx) => {
        const bundle = await repository.loadDriverTaskCompletionBundleForUpdate(
          tx,
          taskId,
        );
        if (!bundle) {
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "DRIVER_TASK_NOT_FOUND",
            `Driver task ${taskId} was not found.`,
            { taskId },
          );
        }
        this.assertOwnedDriverTaskActionAllowed(bundle.task, "depart");
        this.assertDriverTaskTransition(bundle.task, "enroute_pickup");
        const updatedTask = {
          ...this.cloneTask(bundle.task, bundle.order),
          status: "enroute_pickup" as const,
          departedAt: command.departedAt,
        };
        const updatedOrder = this.cloneOrder(bundle.order);
        updatedOrder.status = "enroute_pickup";
        updatedOrder.updatedAt = new Date().toISOString();
        const traceLog = this.buildTraceLog(
          bundle.order.orderId,
          "driver.departed_pickup",
          {
            taskId,
            currentLocation: command.currentLocation ?? null,
          },
        );
        updatedOrder.aggregateVersion = await repository.updateOrderWithCas(
          tx,
          updatedOrder,
          bundle.order.aggregateVersion ?? 1,
        );
        await repository.persistOrderWorkflow(tx, {
          driverTasks: [updatedTask],
          dispatchTraceLogs: [traceLog],
        });
        return {
          updatedTask,
          updatedOrder,
          traceLog,
          assignment: bundle.assignment,
          dispatchJob: bundle.dispatchJob,
        };
      });
      Object.assign(task, committed.updatedTask);
      Object.assign(order, committed.updatedOrder);
      this.applyReplayedDriverTaskCompletionBundle({
        order: committed.updatedOrder,
        task: committed.updatedTask,
        assignment: committed.assignment,
        dispatchJob: committed.dispatchJob,
      });
      this.dispatchTraceLogs = [committed.traceLog, ...this.dispatchTraceLogs];
    } else {
      this.assertDriverTaskTransition(task, "enroute_pickup");
      task.status = "enroute_pickup";
      task.departedAt = command.departedAt;
      order.status = "enroute_pickup";
      order.updatedAt = new Date().toISOString();
      const traceLog = this.appendTrace(
        order.orderId,
        "driver.departed_pickup",
        {
          taskId,
          currentLocation: command.currentLocation ?? null,
        },
      );
      await this.persistChangesRequired(
        {
          orders: [order],
          driverTasks: [task],
          dispatchTraceLogs: [traceLog],
        },
        "depart_driver_task",
      );
    }
    await this.recordAudit(
      {
        actorId: task.driverId,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "driver-task",
        actionName: "depart_task",
        resourceType: "driver_task",
        resourceId: taskId,
        newValuesSummary: {
          status: task.status,
        },
      },
      requestId,
    );
    await this.ownedMobilityTaskEventsService.publishTaskUpdated(
      task,
      order,
      requestId,
    );
    await this.publishLatestDispatchJobUpdate(order.orderId, requestId);
    return this.cloneTask(task);
  }

  private isTravelRouteEdit(
    order: OwnedOrderRecord,
    command: UpdateTenantBookingCommand,
  ) {
    return (
      order.businessDispatchSubtype === "travel_agency_transfer" &&
      order.partnerBookingDetails?.subtype === "travel_agency_transfer" &&
      (order.partnerBookingDetails.routeStops?.length ?? 0) > 0 &&
      (command.pickup !== undefined ||
        command.dropoff !== undefined ||
        command.pickupAddressId !== undefined ||
        command.dropoffAddressId !== undefined)
    );
  }

  private routeGeometry(point: DriverTaskRecord["waypoints"][number]) {
    return {
      sequence: point.sequence,
      label: point.label,
      address: point.address,
      lat: point.lat,
      lng: point.lng,
    };
  }

  private waypointHasCoordinates(point: {
    lat?: number | null;
    lng?: number | null;
  }) {
    return (
      typeof point.lat === "number" &&
      Number.isFinite(point.lat) &&
      Math.abs(point.lat) <= 90 &&
      typeof point.lng === "number" &&
      Number.isFinite(point.lng) &&
      Math.abs(point.lng) <= 180
    );
  }

  private prepareAssignedTravelRouteUpdate(
    task: DriverTaskRecord,
    before: OwnedOrderRecord,
    after: OwnedOrderRecord,
  ): DriverTaskRecord | null {
    if (
      task.sourcePlatform != null ||
      this.forwarderSourceMap.has(before.orderId) ||
      before.orderDomain !== "owned" ||
      before.businessDispatchSubtype !== "travel_agency_transfer" ||
      before.partnerBookingDetails?.subtype !== "travel_agency_transfer" ||
      !before.partnerBookingDetails.routeStops?.length ||
      after.businessDispatchSubtype !== "travel_agency_transfer" ||
      after.partnerBookingDetails?.subtype !== "travel_agency_transfer"
    ) {
      return null;
    }
    const places = [
      after.pickup,
      ...(after.partnerBookingDetails.routeStops ?? []),
      after.dropoff,
    ];
    const previousPlaces = [
      before.pickup,
      ...before.partnerBookingDetails.routeStops,
      before.dropoff,
    ];
    let route: DriverTaskRecord["waypoints"];
    const hasHistory =
      task.routeRevision !== undefined ||
      task.routeHistory !== undefined ||
      task.waypoints.some((point) => point?.routeRevision !== undefined) ||
      before.routeRevision !== undefined ||
      before.routeHistory !== undefined;
    if (task.routeProvided) {
      route = this.getOwnedTravelWaypoints(task, before)!;
    } else if (hasHistory) {
      // The order may currently be unlocated. Validate saved facts against the
      // last navigable snapshot, never invent geometry for its current text.
      const latest = task.routeHistory?.at(-1)?.waypoints;
      const first = latest?.[0];
      const last = latest?.at(-1);
      if (!first || !last) {
        this.getOwnedTravelWaypoints({ ...task, routeProvided: true }, before);
        return null;
      }
      const savedOrder = this.cloneOrder(before);
      savedOrder.pickup = {
        address: first.address,
        lat: first.lat,
        lng: first.lng,
      };
      savedOrder.dropoff = {
        address: last.address,
        lat: last.lat,
        lng: last.lng,
      };
      route = this.getOwnedTravelWaypoints(
        { ...task, routeProvided: true },
        savedOrder,
      )!;
    } else {
      // Legacy unlocated tasks with no reported visits have no history to lose.
      // Unknown reported geometry cannot be manufactured from a later booking.
      if (
        task.waypoints.some(
          (point) => point.arrivedAt != null || point.departedAt != null,
        )
      ) {
        return null;
      }
      if (!places.every((place) => this.waypointHasCoordinates(place))) {
        return null;
      }
      const initialized = this.cloneTask(task, before);
      initialized.routeProvided = true;
      initialized.routeRevision = 1;
      initialized.waypoints = places.map((place, sequence) => ({
        sequence,
        label:
          sequence === 0
            ? "上車點"
            : sequence === places.length - 1
              ? "下車點"
              : `停靠點 ${sequence}`,
        address: place.address,
        lat: place.lat ?? null,
        lng: place.lng ?? null,
        arrivedAt: null,
        departedAt: null,
        routeRevision: 1,
      }));
      initialized.routeHistory = [
        {
          revision: 1,
          waypoints: initialized.waypoints.map((point) =>
            this.routeGeometry(point),
          ),
        },
      ];
      after.routeRevision = initialized.routeRevision;
      after.routeHistory = structuredClone(initialized.routeHistory);
      return initialized;
    }
    if (
      task.routeProvided &&
      places.every(
        (place, index) =>
          place.address === previousPlaces[index]?.address &&
          place.lat === previousPlaces[index]?.lat &&
          place.lng === previousPlaces[index]?.lng,
      )
    ) {
      return null;
    }
    const updated = this.cloneTask(task, before);
    const history = task.routeHistory
      ? structuredClone(task.routeHistory)
      : [
          {
            revision: 1,
            waypoints: route.map((point) => this.routeGeometry(point)),
          },
        ];
    const previousRevision = task.routeRevision ?? 1;
    // Even a legacy route receives a real binding before a text-only edit.
    updated.waypoints = route.map((point) => ({
      ...point,
      routeRevision: point.routeRevision ?? previousRevision,
    }));
    updated.routeRevision = previousRevision;
    updated.routeHistory = history;
    if (!places.every((place) => this.waypointHasCoordinates(place))) {
      updated.routeProvided = false;
      after.routeRevision = updated.routeRevision;
      after.routeHistory = structuredClone(history);
      return updated;
    }
    const latestSnapshot = history[history.length - 1]?.waypoints;
    if (
      !task.routeProvided &&
      latestSnapshot &&
      latestSnapshot.length === places.length &&
      places.every(
        (place, index) =>
          place.address === latestSnapshot[index]?.address &&
          place.lat === latestSnapshot[index]?.lat &&
          place.lng === latestSnapshot[index]?.lng,
      )
    ) {
      updated.routeProvided = true;
      after.routeRevision = updated.routeRevision;
      after.routeHistory = structuredClone(history);
      return updated;
    }
    const revision = previousRevision + 1;
    const geometry = places.map((place, index) => ({
      ...this.routeGeometry(route[index]!),
      address: place.address,
      lat: place.lat ?? null,
      lng: place.lng ?? null,
    }));
    history.push({ revision, waypoints: geometry });
    updated.routeProvided = true;
    updated.routeRevision = revision;
    updated.waypoints = route.map((point, index) =>
      point.arrivedAt != null || point.departedAt != null
        ? { ...point, routeRevision: point.routeRevision ?? previousRevision }
        : { ...point, ...geometry[index]!, routeRevision: revision },
    );
    after.routeRevision = revision;
    after.routeHistory = structuredClone(history);
    return updated;
  }

  /** Only the existing owned travel route is locally writable; forwarded routes remain source-owned. */
  private getOwnedTravelWaypoints(
    task: DriverTaskRecord,
    order: OwnedOrderRecord,
  ) {
    const details = order.partnerBookingDetails;
    if (
      task.sourcePlatform != null ||
      this.forwarderSourceMap.has(order.orderId) ||
      order.orderDomain !== "owned" ||
      order.businessDispatchSubtype !== "travel_agency_transfer" ||
      details?.subtype !== "travel_agency_transfer" ||
      details.routeStops == null
    )
      return null;
    if (Array.isArray(details.routeStops) && details.routeStops.length === 0)
      return null;
    const fail = () => {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TRAVEL_WAYPOINTS_RECONCILIATION_REQUIRED",
        "The canonical travel waypoint sequence requires reconciliation.",
      );
    };
    if (!Array.isArray(details.routeStops) || !Array.isArray(task.waypoints))
      return fail();
    const places = [order.pickup, ...details.routeStops, order.dropoff];
    const samePlace = (
      point: { address: string; lat: number | null; lng: number | null },
      place:
        | { address: string; lat?: number | null; lng?: number | null }
        | undefined,
    ) =>
      place != null &&
      point.address === place.address &&
      point.lat === place.lat &&
      point.lng === place.lng;
    const validGeometry = (
      point: Pick<
        DriverTaskRecord["waypoints"][number],
        "sequence" | "label" | "address" | "lat" | "lng"
      >,
    ) =>
      point != null &&
      typeof point.label === "string" &&
      typeof point.address === "string" &&
      this.waypointHasCoordinates(point);
    const hasHistory =
      task.routeRevision !== undefined ||
      task.routeHistory !== undefined ||
      task.waypoints.some((point) => point?.routeRevision !== undefined) ||
      order.routeRevision !== undefined ||
      order.routeHistory !== undefined;
    const history = task.routeHistory;
    if (
      hasHistory &&
      (!Number.isSafeInteger(task.routeRevision) ||
        !Array.isArray(history) ||
        history.length < 1 ||
        history.length !== task.routeRevision ||
        history.some(
          (revision, index) =>
            !revision ||
            revision.revision !== index + 1 ||
            !Array.isArray(revision.waypoints) ||
            revision.waypoints.length !== places.length ||
            revision.waypoints.some(
              (point, sequence) =>
                !validGeometry(point) || point.sequence !== sequence,
            ),
        ) ||
        history[history.length - 1]!.waypoints.some(
          (point, index) => !samePlace(point, places[index]),
        ))
    )
      return fail();
    if (
      hasHistory &&
      ((order.routeRevision !== undefined) !==
        (order.routeHistory !== undefined) ||
        (order.routeRevision !== undefined &&
          order.routeRevision !== task.routeRevision) ||
        (order.routeHistory !== undefined &&
          (!Array.isArray(order.routeHistory) ||
            order.routeHistory.length !== history!.length ||
            order.routeHistory.some(
              (entry, idx) =>
                !entry ||
                entry.revision !== history![idx]!.revision ||
                !Array.isArray(entry.waypoints) ||
                entry.waypoints.length !== history![idx]!.waypoints.length ||
                entry.waypoints.some(
                  (pt, seq) =>
                    !pt ||
                    pt.sequence !== history![idx]!.waypoints[seq]!.sequence ||
                    pt.label !== history![idx]!.waypoints[seq]!.label ||
                    !samePlace(pt, history![idx]!.waypoints[seq]),
                ),
            ))))
    )
      return fail();
    if (
      task.orderId !== order.orderId ||
      !task.routeProvided ||
      task.waypoints.length !== places.length ||
      task.waypoints.some((point, index) => {
        if (!validGeometry(point) || point.sequence !== index) return true;
        if (!hasHistory) return !samePlace(point, places[index]);
        if (
          !Number.isSafeInteger(point.routeRevision) ||
          point.routeRevision! < 1 ||
          point.routeRevision! > task.routeRevision!
        )
          return true;
        const visited = point.arrivedAt != null || point.departedAt != null;
        const bound = history![point.routeRevision! - 1]?.waypoints[index];
        return (
          !bound ||
          bound.label !== point.label ||
          !samePlace(point, bound) ||
          (!visited &&
            (point.routeRevision !== task.routeRevision ||
              !samePlace(point, places[index])))
        );
      })
    )
      return fail();
    return task.waypoints;
  }

  private waypointTimestamp(value: string, minimum?: string | null) {
    const instant = typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (
      !Number.isFinite(instant) ||
      !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ||
      (minimum != null &&
        (!Number.isFinite(Date.parse(minimum)) ||
          instant < Date.parse(minimum)))
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TRAVEL_WAYPOINT_TIMESTAMP_INVALID",
        "A waypoint event must have a valid timestamp after its preceding event.",
      );
    }
    return instant;
  }

  private assertOwnedTravelVisitsComplete(
    task: DriverTaskRecord,
    order: OwnedOrderRecord,
    completedAt: string,
  ) {
    const route = this.getOwnedTravelWaypoints(task, order);
    if (!route) return;
    let previous: string | null = null;
    for (const [index, point] of route.entries()) {
      if (!point.arrivedAt || (index < route.length - 1 && !point.departedAt)) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "TRAVEL_WAYPOINTS_INCOMPLETE",
          "Report each travel stop arrival and intermediate departure before completing this task.",
        );
      }
      this.waypointTimestamp(point.arrivedAt, previous);
      previous = point.arrivedAt;
      if (index < route.length - 1) {
        this.waypointTimestamp(point.departedAt!, previous);
        previous = point.departedAt;
      }
    }
    this.waypointTimestamp(completedAt, previous);
  }

  private async recordOwnedWaypointVisit(
    taskId: string,
    phase: "pickup_arrive" | "pickup_depart" | "arrive" | "depart",
    sequence: number,
    timestamp: string,
    requestId?: string,
  ): Promise<DriverTaskRecord> {
    const execute = async () => {
      const prepare = (bundle: DriverTaskCompletionBundleRecord) => {
        const task = {
          ...this.cloneTask(bundle.task),
          waypoints: bundle.task.waypoints.map((point) => ({ ...point })),
        };
        const order = this.cloneOrder(bundle.order);
        const route = this.getOwnedTravelWaypoints(task, order);
        if (!route)
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "TRAVEL_WAYPOINTS_UNAVAILABLE",
            "Local waypoint commands are only available for this owned travel task.",
          );
        const last = route.length - 1;
        const pickup = phase === "pickup_arrive" || phase === "pickup_depart";
        const arriving = phase === "pickup_arrive" || phase === "arrive";
        if (
          !Number.isSafeInteger(sequence) ||
          (pickup
            ? sequence !== 0
            : sequence < 1 ||
              sequence > last ||
              (!arriving && sequence === last))
        ) {
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "TRAVEL_WAYPOINT_SEQUENCE_INVALID",
            "The waypoint sequence is outside this command's canonical route.",
          );
        }
        const assignment = bundle.assignment;
        const reconciled = this.isReconciledAssignmentTask(assignment, task);
        const completedPair =
          task.status === "completed" &&
          order.status === "completed" &&
          assignment.status === "completed" &&
          task.assignmentId === assignment.assignmentId &&
          task.taskId === assignment.taskId &&
          task.orderId === assignment.orderId &&
          task.dispatchJobId === assignment.dispatchJobId &&
          task.driverId === assignment.driverId &&
          task.vehicleId === assignment.vehicleId;
        if (
          task.taskId !== taskId ||
          (!reconciled && !completedPair) ||
          bundle.dispatchJob.orderId !== order.orderId ||
          bundle.dispatchJob.dispatchJobId !== task.dispatchJobId
        ) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
            "Waypoint command assignment task requires reconciliation.",
          );
        }
        const point = route[sequence]!;
        const field = arriving ? "arrivedAt" : "departedAt";
        // A retry returns its original reported phase even after later visits. Never rewrite it.
        if (point[field] != null)
          return {
            bundle: { ...bundle, task, order },
            replayed: true,
            traceLog: null,
            outbox: null,
          };
        const expectedStatus =
          phase === "pickup_arrive"
            ? "enroute_pickup"
            : phase === "pickup_depart"
              ? "arrived_pickup"
              : "on_trip";
        if (task.status !== expectedStatus || order.status !== expectedStatus) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "TRAVEL_WAYPOINT_TASK_NOT_ACTIVE",
            "This waypoint action does not match the current task state.",
          );
        }
        if (!pickup) {
          const next = route.findIndex(
            (stop, index) =>
              index > 0 &&
              (index === last
                ? stop.arrivedAt == null
                : stop.departedAt == null),
          );
          if (sequence !== next || (!arriving && point.arrivedAt == null)) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              "TRAVEL_WAYPOINT_OUT_OF_ORDER",
              "Arrive and depart each canonical stop in order.",
            );
          }
        }
        const previous = arriving
          ? sequence === 0
            ? task.departedAt
            : (route[sequence - 1]?.departedAt ?? task.startedAt)
          : point.arrivedAt;
        if (!previous)
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "TRAVEL_WAYPOINT_OUT_OF_ORDER",
            "The preceding travel event has not been reported.",
          );
        this.waypointTimestamp(timestamp, previous);
        point[field] = timestamp;
        if (phase === "pickup_arrive") {
          task.status = "arrived_pickup";
          task.arrivedPickupAt = timestamp;
          order.status = "arrived_pickup";
        }
        if (phase === "pickup_depart") {
          task.status = "on_trip";
          task.startedAt = timestamp;
          order.status = "on_trip";
        }
        const now = new Date().toISOString();
        order.updatedAt = now;
        const event =
          phase === "pickup_arrive"
            ? "driver.arrived_pickup"
            : phase === "pickup_depart"
              ? "driver.started_trip"
              : arriving
                ? "driver.waypoint_arrived"
                : "driver.waypoint_departed";
        const traceLog = this.buildTraceLog(order.orderId, event, {
          taskId,
          waypointSequence: sequence,
          reportedAt: timestamp,
          ...(requestId ? { requestId } : {}),
        });
        const outbox: ConsumerNotificationOutboxRecord | null =
          phase === "pickup_arrive"
            ? {
                outboxId: randomUUID(),
                orderId: order.orderId,
                passengerSubjectRef: resolvePassengerSubjectRef(
                  order.passenger,
                ),
                eventType: "driver_arrived",
                assignmentVersion: null,
                payload: { taskId },
                status: "pending",
                attemptCount: 0,
                nextAttemptAt: now,
                createdAt: now,
                deliveredAt: null,
              }
            : null;
        return {
          bundle: { ...bundle, task, order },
          replayed: false,
          traceLog,
          outbox,
        };
      };
      const repository = this.ownedMobilityRepository;
      const result = repository?.isEnabled()
        ? await repository.withTransaction(async (tx) => {
            const bundle =
              await repository.loadDriverTaskCompletionBundleForUpdate(
                tx,
                taskId,
              );
            if (!bundle)
              throw new ApiRequestError(
                HttpStatus.NOT_FOUND,
                "DRIVER_TASK_NOT_FOUND",
                "Driver task was not found.",
                { taskId },
              );
            const prepared = prepare(bundle);
            if (!prepared.replayed)
              await repository.persistOrderWorkflow(tx, {
                orders: [prepared.bundle.order],
                driverTasks: [prepared.bundle.task],
                dispatchTraceLogs: [prepared.traceLog!],
                ...(prepared.outbox
                  ? { consumerNotificationOutbox: [prepared.outbox] }
                  : {}),
              });
            return prepared;
          })
        : await (async () => {
            const task = this.requireTask(taskId);
            const prepared = prepare({
              task,
              order: this.requireOrder(task.orderId),
              assignment: this.requireAssignment(task.assignmentId),
              dispatchJob: this.requireDispatchJob(task.dispatchJobId),
            });
            if (!prepared.replayed)
              await this.persistChangesRequired(
                {
                  orders: [prepared.bundle.order],
                  driverTasks: [prepared.bundle.task],
                  dispatchTraceLogs: [prepared.traceLog!],
                  ...(prepared.outbox
                    ? { consumerNotificationOutbox: [prepared.outbox] }
                    : {}),
                },
                "record_waypoint_visit",
              );
            // An in-memory cancellation during the persistence await must not be resurrected.
            if (
              !prepared.replayed &&
              !this.isReconciledAssignmentTask(
                this.requireAssignment(task.assignmentId),
                this.requireTask(taskId),
              )
            ) {
              throw new ApiRequestError(
                HttpStatus.CONFLICT,
                "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
                "The waypoint task changed before commit.",
              );
            }
            return prepared;
          })();
      this.applyReplayedDriverTaskCompletionBundle(result.bundle);
      if (result.replayed) return this.cloneTask(result.bundle.task);
      this.dispatchTraceLogs = [result.traceLog!, ...this.dispatchTraceLogs];
      if (result.outbox)
        this.consumerNotificationOutbox = [
          result.outbox,
          ...this.consumerNotificationOutbox,
        ];
      await this.recordAudit(
        {
          actorId: result.bundle.task.driverId,
          actorType: "ops_user",
          tenantId: result.bundle.order.tenantId,
          moduleName: "driver-task",
          actionName:
            phase === "pickup_arrive"
              ? "arrive_pickup"
              : phase === "pickup_depart"
                ? "start_trip"
                : phase === "arrive"
                  ? "arrive_waypoint"
                  : "depart_waypoint",
          resourceType: "driver_task",
          resourceId: taskId,
          newValuesSummary: {
            status: result.bundle.task.status,
            waypointSequence: sequence,
            reportedAt: timestamp,
          },
        },
        requestId,
      );
      await this.ownedMobilityTaskEventsService.publishTaskUpdated(
        result.bundle.task,
        result.bundle.order,
        requestId,
      );
      await this.publishLatestDispatchJobUpdate(
        result.bundle.order.orderId,
        requestId,
      );
      return this.cloneTask(result.bundle.task);
    };
    // DB row locks serialize replicas; the same task queue orders local edits and visits.
    return this.serializeWaypointCommand(taskId, execute);
  }

  private async serializeWaypointCommand<T>(
    taskId: string,
    execute: () => T | Promise<T>,
  ): Promise<T> {
    const previous = this.waypointCommands.get(taskId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(execute);
    this.waypointCommands.set(taskId, pending);
    try {
      return await pending;
    } finally {
      if (this.waypointCommands.get(taskId) === pending)
        this.waypointCommands.delete(taskId);
    }
  }

  async updateDriverTaskEta(
    taskId: string,
    etaMinutes: number,
    requestId?: string,
  ) {
    const task = !this.ownedMobilityRepository?.isEnabled()
      ? this.requireTask(taskId)
      : null;
    if (
      task &&
      task.serviceProductCode === "travel_agency_transfer" &&
      task.routeProvided
    ) {
      return this.serializeWaypointCommand(taskId, () =>
        this.applyUpdateDriverTaskEta(taskId, etaMinutes, requestId),
      );
    }
    return this.applyUpdateDriverTaskEta(taskId, etaMinutes, requestId);
  }

  private async applyUpdateDriverTaskEta(
    taskId: string,
    etaMinutes: number,
    requestId?: string,
  ) {
    const task = this.requireTask(taskId);
    this.assertOwnedDriverTaskActionAllowed(task, "update_eta");
    const order = this.requireOrder(task.orderId);

    const prepare = (
      currentTask: DriverTaskRecord,
      currentOrder: OwnedOrderRecord,
    ) => {
      // Only allow updating ETA for active tasks
      if (
        currentTask.status !== "pending_acceptance" &&
        currentTask.status !== "accepted" &&
        currentTask.status !== "enroute_pickup" &&
        currentTask.status !== "arrived_pickup"
      ) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "TASK_NOT_ACTIVE",
          "Driver task is not in a valid state to update ETA.",
          { status: currentTask.status },
        );
      }

      const updatedOrder = this.cloneOrder(currentOrder);
      const now = new Date().toISOString();
      const oldEta = updatedOrder.etaSnapshot?.etaMinutes ?? 0;
      const lastNotifiedEta =
        updatedOrder.etaSnapshot?.notifiedEtaMinutes ?? oldEta;

      updatedOrder.etaSnapshot = {
        etaMinutes,
        calculatedAt: now,
        notifiedEtaMinutes: lastNotifiedEta,
      };
      updatedOrder.updatedAt = now;

      const traceLog = this.buildTraceLog(
        updatedOrder.orderId,
        "driver.eta_updated",
        {
          taskId,
          oldEtaMinutes: oldEta,
          newEtaMinutes: etaMinutes,
        },
      );

      // Prevent spamming: only notify if ETA change is 3 minutes or more.
      const outbox: ConsumerNotificationOutboxRecord | null =
        Math.abs(etaMinutes - lastNotifiedEta) >= 3
          ? {
              outboxId: randomUUID(),
              orderId: updatedOrder.orderId,
              passengerSubjectRef: resolvePassengerSubjectRef(
                updatedOrder.passenger,
              ),
              eventType: "eta_changed",
              assignmentVersion: null,
              payload: { taskId, etaMinutes, oldEtaMinutes: lastNotifiedEta },
              status: "pending",
              attemptCount: 0,
              nextAttemptAt: now,
              createdAt: now,
              deliveredAt: null,
            }
          : null;
      if (outbox) {
        updatedOrder.etaSnapshot.notifiedEtaMinutes = etaMinutes;
      }
      return { updatedOrder, traceLog, outbox };
    };

    const repository = this.ownedMobilityRepository;
    const committed =
      repository?.isEnabled() &&
      typeof repository.loadDriverTaskCompletionBundleForUpdate ===
        "function" &&
      typeof repository.updateOrderWithCas === "function"
        ? await repository.withTransaction(async (tx) => {
            const bundle =
              await repository.loadDriverTaskCompletionBundleForUpdate(
                tx,
                taskId,
              );
            if (!bundle) {
              throw new ApiRequestError(
                HttpStatus.NOT_FOUND,
                "DRIVER_TASK_NOT_FOUND",
                `Driver task ${taskId} was not found.`,
                { taskId },
              );
            }
            this.assertOwnedDriverTaskActionAllowed(bundle.task, "update_eta");
            const prepared = prepare(bundle.task, bundle.order);
            prepared.updatedOrder.aggregateVersion =
              await repository.updateOrderWithCas(
                tx,
                prepared.updatedOrder,
                bundle.order.aggregateVersion ?? 1,
              );
            await repository.persistOrderWorkflow(tx, {
              dispatchTraceLogs: [prepared.traceLog],
              ...(prepared.outbox
                ? { consumerNotificationOutbox: [prepared.outbox] }
                : {}),
            });
            return { ...prepared, bundle };
          })
        : await (async () => {
            const prepared = prepare(task, order);
            await this.persistChangesRequired(
              {
                orders: [prepared.updatedOrder],
                dispatchTraceLogs: [prepared.traceLog],
                ...(prepared.outbox
                  ? { consumerNotificationOutbox: [prepared.outbox] }
                  : {}),
              },
              "update_eta",
            );
            return { ...prepared, bundle: null };
          })();

    Object.assign(order, committed.updatedOrder);
    if (committed.bundle) {
      Object.assign(task, committed.bundle.task);
      this.applyReplayedDriverTaskCompletionBundle({
        ...committed.bundle,
        order: committed.updatedOrder,
      });
    } else {
      this.applyAuthoritativeOrder(committed.updatedOrder);
    }
    this.dispatchTraceLogs = [committed.traceLog, ...this.dispatchTraceLogs];

    await this.recordAudit(
      {
        actorId: task.driverId,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "driver-task",
        actionName: "update_eta",
        resourceType: "driver_task",
        resourceId: taskId,
        newValuesSummary: {
          etaMinutes,
        },
      },
      requestId,
    );

    await this.ownedMobilityTaskEventsService.publishTaskUpdated(
      task,
      order,
      requestId,
    );
    await this.publishLatestDispatchJobUpdate(order.orderId, requestId);

    return this.cloneTask(task);
  }

  async arrivedPickup(
    taskId: string,
    command: DriverArrivedPickupCommand,
    requestId?: string,
  ) {
    const task = this.requireTask(taskId);
    this.assertOwnedDriverTaskActionAllowed(task, "arrived_pickup");
    if (command.waypointSequence !== undefined) {
      return this.recordOwnedWaypointVisit(
        taskId,
        "arrive",
        command.waypointSequence,
        command.arrivedAt,
        requestId,
      );
    }
    if (this.getOwnedTravelWaypoints(task, this.requireOrder(task.orderId))) {
      return this.recordOwnedWaypointVisit(
        taskId,
        "pickup_arrive",
        0,
        command.arrivedAt,
        requestId,
      );
    }
    if (task.status === "arrived_pickup") {
      return this.cloneTask(task);
    }
    const order = this.requireOrder(task.orderId);
    this.assertDriverTaskTransition(task, "arrived_pickup");
    task.status = "arrived_pickup";
    task.arrivedPickupAt = command.arrivedAt;
    order.status = "arrived_pickup";
    order.updatedAt = new Date().toISOString();
    const traceLog = this.appendTrace(order.orderId, "driver.arrived_pickup", {
      taskId,
    });
    const now = new Date().toISOString();
    const passengerSubjectRef = resolvePassengerSubjectRef(order.passenger);
    const driverArrivedOutbox: ConsumerNotificationOutboxRecord = {
      outboxId: randomUUID(),
      orderId: order.orderId,
      passengerSubjectRef,
      eventType: "driver_arrived",
      assignmentVersion: null,
      payload: { taskId },
      status: "pending",
      attemptCount: 0,
      nextAttemptAt: now,
      createdAt: now,
      deliveredAt: null,
    };
    await this.persistChangesRequired(
      {
        orders: [order],
        driverTasks: [task],
        dispatchTraceLogs: [traceLog],
        consumerNotificationOutbox: [driverArrivedOutbox],
      },
      "arrived_pickup",
    );
    await this.recordAudit(
      {
        actorId: task.driverId,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "driver-task",
        actionName: "arrive_pickup",
        resourceType: "driver_task",
        resourceId: taskId,
        newValuesSummary: {
          status: task.status,
        },
      },
      requestId,
    );
    await this.ownedMobilityTaskEventsService.publishTaskUpdated(
      task,
      order,
      requestId,
    );
    await this.publishLatestDispatchJobUpdate(order.orderId, requestId);
    return this.cloneTask(task);
  }

  async startDriverTask(
    taskId: string,
    command: DriverStartTaskCommand,
    requestId?: string,
  ) {
    const task = this.requireTask(taskId);
    this.assertOwnedDriverTaskActionAllowed(task, "start");
    if (this.getOwnedTravelWaypoints(task, this.requireOrder(task.orderId))) {
      return this.recordOwnedWaypointVisit(
        taskId,
        "pickup_depart",
        0,
        command.startedAt,
        requestId,
      );
    }
    if (task.status !== "arrived_pickup") {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PICKUP_NOT_ARRIVED",
        "Cannot start trip before arriving at pickup.",
      );
    }
    const order = this.requireOrder(task.orderId);
    task.status = "on_trip";
    task.startedAt = command.startedAt;
    order.status = "on_trip";
    order.updatedAt = new Date().toISOString();
    const traceLog = this.appendTrace(order.orderId, "driver.started_trip", {
      taskId,
    });
    await this.persistChangesRequired(
      {
        orders: [order],
        driverTasks: [task],
        dispatchTraceLogs: [traceLog],
      },
      "start_driver_task",
    );
    await this.recordAudit(
      {
        actorId: task.driverId,
        actorType: "ops_user",
        tenantId: null,
        moduleName: "driver-task",
        actionName: "start_trip",
        resourceType: "driver_task",
        resourceId: taskId,
        newValuesSummary: {
          status: task.status,
        },
      },
      requestId,
    );
    await this.ownedMobilityTaskEventsService.publishTaskUpdated(
      task,
      order,
      requestId,
    );
    await this.publishLatestDispatchJobUpdate(order.orderId, requestId);
    return this.cloneTask(task);
  }

  async completeDriverTask(
    taskId: string,
    command: DriverCompleteTaskCommand,
    requestId?: string,
  ) {
    const task = !this.ownedMobilityRepository?.isEnabled()
      ? this.requireTask(taskId)
      : null;
    if (
      task &&
      task.serviceProductCode === "travel_agency_transfer" &&
      task.routeProvided
    ) {
      return this.serializeWaypointCommand(taskId, () =>
        this.applyCompleteDriverTask(taskId, command, requestId),
      );
    }
    return this.applyCompleteDriverTask(taskId, command, requestId);
  }

  private async applyCompleteDriverTask(
    taskId: string,
    command: DriverCompleteTaskCommand,
    requestId?: string,
  ) {
    // Snapshot supplied facts before a database lock/other asynchronous work.
    // Malformed shapes remain malformed so validation cannot invent fields.
    command = {
      ...command,
      ...(command.actualFareBreakdown &&
      typeof command.actualFareBreakdown === "object" &&
      !Array.isArray(command.actualFareBreakdown)
        ? { actualFareBreakdown: { ...command.actualFareBreakdown } }
        : {}),
    };
    const proof = {
      photos: [...(command.proof?.photos ?? [])],
      signatureId: command.proof?.signatureId ?? null,
      expenseItems: [...(command.proof?.expenseItems ?? [])],
    };
    this.assertCompletionProofPhotos(proof.photos);
    const proofHasEvidence = this.hasCompletionProofEvidence(proof);

    if (this.ownedMobilityRepository?.isEnabled()) {
      return this.completeDriverTaskWithDatabase(
        taskId,
        command,
        requestId,
        proof,
        proofHasEvidence,
      );
    }

    const task = this.requireTask(taskId);
    this.assertOwnedDriverTaskActionAllowed(task, "complete");
    const assignment = this.requireAssignment(task.assignmentId);
    const order = this.requireOrder(task.orderId);

    if (requestId) {
      const replayedTask = this.replayDriverCompletion(task, order, requestId);
      if (replayedTask) {
        return replayedTask;
      }
    }

    if (task.status === "completed") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TASK_ALREADY_COMPLETED",
        "Driver task has already been completed.",
      );
    }

    if (task.status !== "on_trip" && task.status !== "proof_pending") {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TASK_NOT_ACTIVE",
        "Driver task cannot be completed from the current status.",
        {
          status: task.status,
        },
      );
    }

    this.assertOwnedTravelVisitsComplete(task, order, command.completedAt);

    if (
      order.fixedPrice &&
      command.fare &&
      order.quotedFare &&
      command.fare.amountMinor !== order.quotedFare.amountMinor
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FIXED_PRICE_IMMUTABLE",
        "Fare cannot be changed for a fixed-price job.",
        {
          assignmentType: assignment.assignmentType,
        },
      );
    }

    const actualFareBreakdown = this.captureActualFareBreakdown(order, command);
    const receiptIdentity = await this.captureCompletionIdentity(order, task);
    const driverSurnameSnapshot = receiptIdentity.surname ?? {};

    if (proof.photos.length < order.proofRequirements.minPhotoCount) {
      await this.markDriverTaskProofPending(
        task,
        assignment,
        order,
        proof,
        command,
        requestId,
      );
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "MIN_PHOTO_COUNT_NOT_MET",
        "Completion proof does not satisfy minimum photo count.",
        {
          minPhotoCount: order.proofRequirements.minPhotoCount,
        },
      );
    }

    if (order.proofRequirements.signoffRequired && !proof.signatureId) {
      await this.markDriverTaskProofPending(
        task,
        assignment,
        order,
        proof,
        command,
        requestId,
      );
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PROOF_REQUIRED",
        "Signoff proof is required before completion.",
        {
          requirement: "signature",
        },
      );
    }

    if (
      order.proofRequirements.expenseProofRequired &&
      (proof.expenseItems?.length ?? 0) === 0
    ) {
      await this.markDriverTaskProofPending(
        task,
        assignment,
        order,
        proof,
        command,
        requestId,
      );
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "EXPENSE_PROOF_REQUIRED",
        "Expense proof is required before completion.",
        {
          requirement: "expense_items",
        },
      );
    }

    const certificateEvent =
      order.runtimeProfileCode === "multi_taxi_direct"
        ? this.buildMultiTaxiCertificateEvent(
            order,
            task,
            {
              ...command,
              ...(actualFareBreakdown ? { actualFareBreakdown } : {}),
            },
            proof,
            driverSurnameSnapshot,
            await this.captureMultiTaxiE04(
              order,
              actualFareBreakdown,
              receiptIdentity,
            ),
          )
        : null;

    const finalizeCompletion = async () => {
      const now = new Date().toISOString();
      task.status = "completed";
      task.completedAt = command.completedAt;
      task.actualDistanceKm = command.actualDistanceKm;
      task.actualDurationSec = command.actualDurationSec;
      Object.assign(task, driverSurnameSnapshot);
      task.fare = order.fixedPrice ? order.quotedFare : (command.fare ?? null);
      if (actualFareBreakdown) {
        task.actualFareBreakdown = { ...actualFareBreakdown };
      }
      task.proof = proofHasEvidence ? proof : null;
      assignment.status = "completed";
      assignment.updatedAt = now;
      order.status = "completed";
      order.updatedAt = now;

      const traceLog = this.appendTrace(
        order.orderId,
        "driver.completed_trip",
        {
          taskId,
          assignmentId: assignment.assignmentId,
          completedAt: command.completedAt,
          requestId: requestId ?? null,
        },
      );
      this.persistChanges(
        {
          orders: [order],
          dispatchAssignments: [assignment],
          driverTasks: [task],
          dispatchTraceLogs: [traceLog],
        },
        "complete_driver_task",
      );
      await this.recordAudit(
        {
          actorId: task.driverId,
          actorType: "ops_user",
          tenantId: null,
          moduleName: "driver-task",
          actionName: "complete_trip",
          resourceType: "driver_task",
          resourceId: taskId,
          newValuesSummary: {
            status: task.status,
            completedAt: command.completedAt,
          },
        },
        requestId,
      );
      await this.publishTenantOrderWebhook(order, "order.completed", now, {
        completedAt: command.completedAt,
        taskId,
        assignmentId: assignment.assignmentId,
      });
      await this.publishCompletedTripSettlementEvent(order, task);
      if (certificateEvent) {
        if (this.multiTaxiRepository) {
          await this.multiTaxiRepository.upsertTripOperationalRecord(
            this.buildMultiTaxiTripOperationalRecord(
              order,
              assignment,
              task,
              certificateEvent,
              proof,
            ),
          );
        }
        await this.publishMultiTaxiCertificateEvent(certificateEvent);
      }
      await this.ownedMobilityTaskEventsService.publishTaskUpdated(
        this.cloneTaskWithDetachedActualFare(task),
        order,
        requestId,
      );
      await this.publishLatestDispatchJobUpdate(order.orderId, requestId);

      return this.cloneTask(task);
    };

    if (
      this.tenantPartnerService &&
      typeof this.tenantPartnerService.consumeTenantQuota === "function" &&
      order.tenantId &&
      order.bookingId
    ) {
      return this.afterMaybePromise(
        this.tenantPartnerService.consumeTenantQuota({
          tenantId: order.tenantId,
          bookingId: order.bookingId,
        }),
        finalizeCompletion,
      );
    }

    return finalizeCompletion();
  }

  private async completeDriverTaskWithDatabase(
    taskId: string,
    command: DriverCompleteTaskCommand,
    requestId: string | undefined,
    proof: Required<Pick<CompletionProofBundle, "photos" | "expenseItems">> & {
      signatureId: string | null;
    },
    proofHasEvidence: boolean,
  ) {
    const result = await this.ownedMobilityRepository!.withTransaction(
      async (tx) => {
        const bundle =
          await this.ownedMobilityRepository!.loadDriverTaskCompletionBundleForUpdate(
            tx,
            taskId,
          );
        if (!bundle) {
          throw new ApiRequestError(
            HttpStatus.NOT_FOUND,
            "DRIVER_TASK_NOT_FOUND",
            "Driver task was not found.",
            { taskId },
          );
        }

        return this.finalizeDriverTaskCompletionInTransaction(tx, {
          bundle,
          command,
          ...(requestId ? { requestId } : {}),
          proof,
          proofHasEvidence,
        });
      },
    );

    if (result.outcome === "replayed") {
      this.applyReplayedDriverTaskCompletionBundle(result.bundle);
      return this.cloneTask(result.bundle.task);
    }

    const committed = result.committed;
    await this.applyCommittedDriverTaskCompletion(committed, requestId);
    this.triggerDriverCompletionOutboxDispatch();
    if (committed.proofPendingTransitionOccurredAt) {
      this.driverProofPushDispatcher?.dispatchProofRequired(
        committed.task,
        committed.proofPendingTransitionOccurredAt,
        requestId,
      );
    }
    if (committed.errorToThrow) {
      throw committed.errorToThrow;
    }
    return this.cloneTask(committed.task);
  }

  private async finalizeDriverTaskCompletionInTransaction(
    tx: OwnedMobilityQueryExecutor,
    params: {
      bundle: DriverTaskCompletionBundleRecord;
      command: DriverCompleteTaskCommand;
      requestId?: string;
      proof: Required<
        Pick<CompletionProofBundle, "photos" | "expenseItems">
      > & {
        signatureId: string | null;
      };
      proofHasEvidence: boolean;
    },
  ): Promise<DriverTaskCompletionTransactionResult> {
    const order = this.cloneOrder(params.bundle.order);
    const dispatchJob = { ...params.bundle.dispatchJob };
    const assignment = { ...params.bundle.assignment };
    const task = this.cloneTask(params.bundle.task);
    const previousTaskStatus = task.status;
    this.assertOwnedDriverTaskActionAllowed(task, "complete");

    // A terminal replay may return its prior result, but every new completion
    // (including proof_pending writes) must reconcile before changing capacity.
    if (
      task.status !== "completed" &&
      !this.isReconciledAssignmentTask(assignment, task)
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ASSIGNMENT_TASK_RECONCILIATION_REQUIRED",
        "Completion assignment task requires reconciliation.",
      );
    }

    if (params.requestId) {
      const replayedTask = await this.replayDriverCompletionFromRepository(
        tx,
        task,
        order,
        params.requestId,
      );
      if (replayedTask) {
        return {
          outcome: "replayed",
          bundle: {
            order,
            dispatchJob,
            assignment,
            task: replayedTask,
          },
        };
      }
    }

    if (task.status === "completed") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "TASK_ALREADY_COMPLETED",
        "Driver task has already been completed.",
      );
    }

    if (task.status !== "on_trip" && task.status !== "proof_pending") {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TASK_NOT_ACTIVE",
        "Driver task cannot be completed from the current status.",
        {
          status: task.status,
        },
      );
    }

    this.assertOwnedTravelVisitsComplete(
      task,
      order,
      params.command.completedAt,
    );

    if (
      order.fixedPrice &&
      params.command.fare &&
      order.quotedFare &&
      params.command.fare.amountMinor !== order.quotedFare.amountMinor
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FIXED_PRICE_IMMUTABLE",
        "Fare cannot be changed for a fixed-price job.",
        {
          assignmentType: assignment.assignmentType,
        },
      );
    }

    const actualFareBreakdown = this.captureActualFareBreakdown(
      order,
      params.command,
    );
    const receiptIdentity = await this.captureCompletionIdentity(order, task);
    const driverSurnameSnapshot = receiptIdentity.surname ?? {};
    const proofPendingError = this.buildDriverTaskProofPendingError(
      order,
      params.proof,
    );

    if (proofPendingError) {
      const now = new Date().toISOString();
      task.status = "proof_pending";
      task.actualDistanceKm = params.command.actualDistanceKm;
      task.actualDurationSec = params.command.actualDurationSec;
      task.proof = params.proofHasEvidence ? params.proof : null;
      order.status = "proof_pending";
      order.updatedAt = now;
      assignment.updatedAt = now;

      const traceLog = this.buildTraceLog(
        order.orderId,
        "driver.proof_pending",
        {
          taskId: task.taskId,
          assignmentId: assignment.assignmentId,
          missingItems: this.describeMissingCompletionProof(
            order,
            params.proof,
          ),
          requestId: params.requestId ?? null,
        },
      );

      await this.ownedMobilityRepository!.persistOrderWorkflow(tx, {
        orders: [this.cloneOrder(order)],
        dispatchAssignments: [{ ...assignment }],
        driverTasks: [this.cloneTask(task)],
        dispatchTraceLogs: [this.cloneTraceLog(traceLog)],
      });

      return {
        outcome: "committed",
        committed: {
          order,
          assignment,
          task,
          traceLog,
          quotaConsumption: null,
          outcome: "proof_pending",
          errorToThrow: proofPendingError,
          proofPendingTransitionOccurredAt:
            previousTaskStatus === "on_trip" ? now : null,
        },
      };
    }

    let quotaConsumption: TenantQuotaConsumptionCommitResult | null = null;

    if (
      this.tenantPartnerService &&
      typeof this.tenantPartnerService.prepareTenantQuotaConsumption ===
        "function" &&
      order.tenantId &&
      order.bookingId
    ) {
      quotaConsumption =
        await this.tenantPartnerService.prepareTenantQuotaConsumption(tx, {
          tenantId: order.tenantId,
          bookingId: order.bookingId,
        });
    }

    const certificateEvent =
      order.runtimeProfileCode === "multi_taxi_direct"
        ? this.buildMultiTaxiCertificateEvent(
            order,
            task,
            {
              ...params.command,
              ...(actualFareBreakdown ? { actualFareBreakdown } : {}),
            },
            params.proof,
            driverSurnameSnapshot,
            await this.captureMultiTaxiE04(
              order,
              actualFareBreakdown,
              receiptIdentity,
            ),
          )
        : null;

    const now = new Date().toISOString();
    task.status = "completed";
    task.completedAt = params.command.completedAt;
    task.actualDistanceKm = params.command.actualDistanceKm;
    task.actualDurationSec = params.command.actualDurationSec;
    Object.assign(task, driverSurnameSnapshot);
    task.fare = order.fixedPrice
      ? order.quotedFare
      : (params.command.fare ?? null);
    if (actualFareBreakdown) {
      task.actualFareBreakdown = { ...actualFareBreakdown };
    }
    task.proof = params.proofHasEvidence ? params.proof : null;
    assignment.status = "completed";
    assignment.updatedAt = now;
    order.status = "completed";
    order.updatedAt = now;

    const traceLog = this.buildTraceLog(
      order.orderId,
      "driver.completed_trip",
      {
        taskId: task.taskId,
        assignmentId: assignment.assignmentId,
        completedAt: params.command.completedAt,
        requestId: params.requestId ?? null,
      },
    );

    const passengerSubjectRef = resolvePassengerSubjectRef(order.passenger);
    const receiptReadyOutbox: ConsumerNotificationOutboxRecord = {
      outboxId: randomUUID(),
      orderId: order.orderId,
      passengerSubjectRef,
      eventType: "receipt_ready",
      assignmentVersion: null,
      payload: { taskId: task.taskId, fareTotal: task.fare?.amountMinor ?? 0 },
      status: "pending",
      attemptCount: 0,
      nextAttemptAt: now,
      createdAt: now,
      deliveredAt: null,
    };

    await this.ownedMobilityRepository!.persistOrderWorkflow(tx, {
      orders: [this.cloneOrder(order)],
      dispatchAssignments: [{ ...assignment }],
      driverTasks: [this.cloneTask(task)],
      dispatchTraceLogs: [this.cloneTraceLog(traceLog)],
      consumerNotificationOutbox: [receiptReadyOutbox],
    });
    // SD §7.6: a valid completion releases the shared reservation, in the
    // same transaction as the completion write.
    await this.ownedMobilityRepository!.releaseDispatchResourceReservations(
      assignment.assignmentId,
      tx,
    );
    if (certificateEvent && this.multiTaxiRepository) {
      await this.multiTaxiRepository.persistTripOperationalRecordInTransaction(
        tx,
        this.buildMultiTaxiTripOperationalRecord(
          order,
          assignment,
          task,
          certificateEvent,
          params.proof,
        ),
      );
    }
    await this.persistDriverCompletionOutbox(tx, {
      order,
      dispatchJob,
      assignment,
      task,
      requestId: params.requestId ?? null,
      certificateEvent,
      quotaConsumption,
    });

    return {
      outcome: "committed",
      committed: {
        order,
        assignment,
        task,
        traceLog,
        quotaConsumption,
        outcome: "completed",
        errorToThrow: null,
        certificateEvent,
      },
    };
  }

  private async applyCommittedDriverTaskCompletion(
    committed: DriverTaskCompletionCommitResult,
    requestId?: string,
  ) {
    if (
      committed.quotaConsumption &&
      this.tenantPartnerService &&
      typeof this.tenantPartnerService.applyCommittedQuotaConsumption ===
        "function"
    ) {
      this.tenantPartnerService.applyCommittedQuotaConsumption(
        committed.quotaConsumption,
      );
    }

    this.orders = [
      this.cloneOrder(committed.order),
      ...this.orders.filter(
        (order) => order.orderId !== committed.order.orderId,
      ),
    ];
    this.dispatchAssignments = [
      { ...committed.assignment },
      ...this.dispatchAssignments.filter(
        (assignment) =>
          assignment.assignmentId !== committed.assignment.assignmentId,
      ),
    ];
    this.driverTasks = [
      this.cloneTask(committed.task),
      ...this.driverTasks.filter(
        (task) => task.taskId !== committed.task.taskId,
      ),
    ];
    this.dispatchTraceLogs = [
      this.cloneTraceLog(committed.traceLog),
      ...this.dispatchTraceLogs.filter(
        (traceLog) => traceLog.traceId !== committed.traceLog.traceId,
      ),
    ];

    const now = new Date().toISOString();
    if (
      !this.ownedMobilityRepository ||
      !this.ownedMobilityRepository.isEnabled() ||
      !(
        "claimNextRecoverableDriverCompletionOutbox" in
        this.ownedMobilityRepository
      )
    ) {
      if (committed.outcome === "completed") {
        await this.recordAudit(
          {
            actorId: committed.task.driverId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "driver-task",
            actionName: "complete_trip",
            resourceType: "driver_task",
            resourceId: committed.task.taskId,
            newValuesSummary: {
              status: committed.task.status,
              completedAt: committed.task.completedAt,
            },
          },
          requestId,
        );
        await this.publishTenantOrderWebhook(
          committed.order,
          "order.completed",
          now,
          {
            completedAt: committed.task.completedAt,
            taskId: committed.task.taskId,
            assignmentId: committed.assignment.assignmentId,
          },
        );
        await this.publishCompletedTripSettlementEvent(
          committed.order,
          committed.task,
        );
        if (committed.certificateEvent) {
          await this.publishMultiTaxiCertificateEvent(
            committed.certificateEvent,
          );
        }
      }
      await this.ownedMobilityTaskEventsService.publishTaskUpdated(
        this.cloneTaskWithDetachedActualFare(committed.task),
        committed.order,
        requestId,
      );
      await this.publishLatestDispatchJobUpdate(
        committed.order.orderId,
        requestId,
      );
    }
  }

  private applyReplayedDriverTaskCompletionBundle(
    bundle: DriverTaskCompletionBundleRecord,
  ) {
    this.orders = [
      this.cloneOrder(bundle.order),
      ...this.orders.filter((order) => order.orderId !== bundle.order.orderId),
    ];
    this.dispatchAssignments = [
      { ...bundle.assignment },
      ...this.dispatchAssignments.filter(
        (assignment) =>
          assignment.assignmentId !== bundle.assignment.assignmentId,
      ),
    ];
    this.driverTasks = [
      this.cloneTask(bundle.task),
      ...this.driverTasks.filter((task) => task.taskId !== bundle.task.taskId),
    ];
  }

  private captureActualFareBreakdown(
    order: OwnedOrderRecord,
    command: DriverCompleteTaskCommand,
  ): ActualTripFareBreakdown | undefined {
    const candidate = command.actualFareBreakdown;
    if (candidate === undefined) {
      return undefined;
    }
    const fields = [
      "startMinor",
      "distanceMinor",
      "delayMinor",
      "nightMinor",
    ] as const;
    const fare = order.fixedPrice ? order.quotedFare : command.fare;
    if (
      !candidate ||
      typeof candidate !== "object" ||
      Array.isArray(candidate) ||
      fields.some(
        (field) =>
          !Object.prototype.hasOwnProperty.call(candidate, field) ||
          !Number.isSafeInteger(candidate[field]) ||
          candidate[field] < 0,
      ) ||
      !fare ||
      normalisePlatformCurrency(fare.currency) !== PLATFORM_CURRENCY ||
      !Number.isSafeInteger(fare.amountMinor) ||
      fare.amountMinor < 0
    ) {
      throw new ApiRequestError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "ACTUAL_FARE_BREAKDOWN_INVALID",
        "Actual fare components require all four nonnegative safe integers and a canonical NTD fare.",
      );
    }
    const total = fields.reduce((sum, field) => sum + candidate[field], 0);
    if (!Number.isSafeInteger(total)) {
      throw new ApiRequestError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "ACTUAL_FARE_BREAKDOWN_INVALID",
        "Actual fare component total must be a safe integer.",
      );
    }
    // Do not impose a fare/toll total convention. The Receipt task still needs
    // an authoritative convention; this producer only captures supplied facts.
    return {
      startMinor: candidate.startMinor,
      distanceMinor: candidate.distanceMinor,
      delayMinor: candidate.delayMinor,
      nightMinor: candidate.nightMinor,
    };
  }

  private async captureCompletionIdentity(
    order: OwnedOrderRecord,
    task: DriverTaskRecord,
  ) {
    if (
      order.runtimeProfileCode === "multi_taxi_direct" &&
      this.regulatoryRegistryService.getDriverCompletionReceiptIdentity
    ) {
      return this.regulatoryRegistryService.getDriverCompletionReceiptIdentity(
        task.driverId,
      );
    }
    return {
      surname:
        this.regulatoryRegistryService.getDriverDeclaredSurnameSnapshot?.(
          task.driverId,
        ) ?? null,
      driverRegistrationMasked: null,
    };
  }

  private async captureMultiTaxiE04(
    order: OwnedOrderRecord,
    actualFareBreakdown: ActualTripFareBreakdown | undefined,
    identity: {
      surname: DriverDeclaredSurnameSnapshot | null;
      driverRegistrationMasked: string | null;
    },
  ): Promise<CertificateE04Snapshot | undefined> {
    const operatorId = order.operatingAuthorizationId
      ? await this.receiptRegistryRepository?.findCompletionOperatorId(
          order.operatingAuthorizationId,
        )
      : null;
    const fleetOperatorName = operatorId
      ? await this.receiptFleetRepository?.findReceiptOperatorName(operatorId)
      : null;
    const paymentMethodDisplay = order.passenger.passengerId
      ? await this.receiptPaymentMethods?.getReceiptDisplay(
          order.passenger.passengerId,
          order.paymentMethodTokenRef,
        )
      : null;
    const driverSurname = identity.surname?.driverSurname;
    const driverRegistrationMasked = identity.driverRegistrationMasked;
    // Incomplete authority remains absent; the existing writer/mapper retains
    // its missing-fields response. Never fill gaps from IDs, quotes or names.
    if (
      !actualFareBreakdown ||
      !fleetOperatorName ||
      !driverSurname ||
      !driverRegistrationMasked ||
      !paymentMethodDisplay ||
      Array.from(fleetOperatorName.trim()).length > 200 ||
      Array.from(driverSurname.trim()).length > 40
    )
      return undefined;
    return {
      fleetOperatorName,
      driverSurname,
      driverRegistrationMasked,
      paymentMethodDisplay,
      fareBreakdown: { ...actualFareBreakdown },
    };
  }

  private buildMultiTaxiCertificateEvent(
    order: OwnedOrderRecord,
    task: DriverTaskRecord,
    command: DriverCompleteTaskCommand,
    proof: Required<Pick<CompletionProofBundle, "photos" | "expenseItems">> & {
      signatureId: string | null;
    },
    driverSurnameSnapshot: Partial<DriverDeclaredSurnameSnapshot> = {},
    e04Snapshot?: CertificateE04Snapshot,
  ): OwnedMobilityMultiTaxiTripCompletedEvent {
    const fare = order.fixedPrice ? order.quotedFare : command.fare;
    const plateNo =
      this.regulatoryRegistryService
        .listVehicles()
        .find((vehicle) => vehicle.vehicleId === task.vehicleId)?.plateNo ??
      null;
    if (
      !task.startedAt ||
      !plateNo ||
      !fare ||
      normalisePlatformCurrency(fare.currency) !== PLATFORM_CURRENCY ||
      !Number.isFinite(fare.amountMinor) ||
      fare.amountMinor < 0 ||
      !Number.isFinite(command.actualDistanceKm) ||
      command.actualDistanceKm < 0 ||
      !Number.isFinite(command.actualDurationSec) ||
      command.actualDurationSec < 0
    ) {
      throw new ApiRequestError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "MULTI_TAXI_CERTIFICATE_FIELDS_REQUIRED",
        "A completed multi-taxi trip requires canonical timing, vehicle, distance, duration, and NTD fare fields.",
        {
          orderId: order.orderId,
          taskId: task.taskId,
        },
      );
    }
    const actualFareBreakdown = this.captureActualFareBreakdown(order, command);
    const tollMinor = proof.expenseItems
      .filter((item) => item.type.trim().toLowerCase() === "toll")
      .reduce((sum, item) => sum + item.amountMinor, 0);
    return {
      runtimeProfileCode: "multi_taxi_direct",
      orderId: order.orderId,
      tripId: task.taskId,
      ...driverSurnameSnapshot,
      ...(e04Snapshot ? { e04Snapshot: structuredClone(e04Snapshot) } : {}),
      plateNo,
      pickupAt: task.startedAt,
      dropoffAt: command.completedAt,
      travelDurationSeconds: command.actualDurationSec,
      routeSummary: `${order.pickup.address} → ${order.dropoff.address}`,
      distanceMeters: Math.round(command.actualDistanceKm * 1000),
      fareMinor: fare.amountMinor,
      ...(actualFareBreakdown ? { actualFareBreakdown } : {}),
      tollMinor,
      currency: PLATFORM_CURRENCY,
      consumerServicePhone:
        process.env.MULTI_TAXI_CERTIFICATE_SERVICE_PHONE ??
        DEFAULT_CERTIFICATE_SERVICE_PHONE,
      authorityComplaintPhone:
        process.env.MULTI_TAXI_AUTHORITY_COMPLAINT_PHONE ??
        DEFAULT_AUTHORITY_COMPLAINT_PHONE,
      completedAt: command.completedAt,
    };
  }

  private buildMultiTaxiTripOperationalRecord(
    order: OwnedOrderRecord,
    assignment: DispatchAssignmentRecord,
    task: DriverTaskRecord,
    certificateEvent: OwnedMobilityMultiTaxiTripCompletedEvent,
    proof: Required<Pick<CompletionProofBundle, "photos" | "expenseItems">> & {
      signatureId: string | null;
    },
  ): StoredMultiTaxiTripOperationalRecord {
    const latestDisclosure = this.findPassengerAssignmentDisclosure(
      order.orderId,
    );
    const hasTollExpenseItems = proof.expenseItems.some(
      (item) => item.type.trim().toLowerCase() === "toll",
    );
    const payableFareMinor = Math.max(
      0,
      Math.round(
        latestDisclosure?.routeFare.payableFareMinor ??
          order.quotedFare?.amountMinor ??
          certificateEvent.fareMinor,
      ),
    );
    const generatedAt = certificateEvent.completedAt;
    const retainUntil = computeTwoCalendarYearRetentionFloorIso(generatedAt);

    return {
      recordId: `mtr-${order.orderId}`,
      orderId: order.orderId,
      orderNo: order.orderNo,
      tripId: certificateEvent.tripId,
      assignmentId: assignment.assignmentId,
      driverId: task.driverId ?? assignment.driverId ?? null,
      vehicleId: task.vehicleId,
      plateNo: certificateEvent.plateNo,
      reservedAt: order.reservationWindowStart ?? order.createdAt,
      pickupAt: certificateEvent.pickupAt,
      dropoffAt: certificateEvent.dropoffAt,
      route: {
        encodedPolyline: null,
        pointCount: 0,
        distanceMeters: certificateEvent.distanceMeters,
        durationSeconds: certificateEvent.travelDurationSeconds,
        source: "pickup_dropoff_summary",
        routeSummary: certificateEvent.routeSummary,
      },
      payableFareMinor,
      actualFareMinor: Math.max(0, Math.round(certificateEvent.fareMinor)),
      collectedFareMinor: null,
      paymentStatus: "unknown",
      tollMinor: Math.max(0, Math.round(certificateEvent.tollMinor)),
      tollSource: hasTollExpenseItems ? "driver_proof" : "none",
      currency: PLATFORM_CURRENCY,
      farePolicyVersion:
        latestDisclosure?.routeFare.farePolicyVersion ?? "multi-taxi-v1",
      chargingMode:
        latestDisclosure?.routeFare.chargingMode === "fixed_quote"
          ? "platform_quote"
          : latestDisclosure?.routeFare.chargingMode === "meter_estimate"
            ? "meter"
            : order.fixedPrice
              ? "platform_quote"
              : "meter",
      generatedAt,
      retainUntil,
    };
  }

  private async publishCompletedTripSettlementEvent(
    order: OwnedOrderRecord,
    task: DriverTaskRecord,
  ): Promise<void> {
    const payload = this.buildCompletedTripSettlementEvent(order, task);
    if (!payload || !this.eventEmitter) {
      return;
    }

    await this.eventEmitter.emitAsync(
      OWNED_MOBILITY_TRIP_COMPLETED_EVENT,
      payload,
    );
  }

  private buildCompletedTripSettlementEvent(
    order: OwnedOrderRecord,
    task: DriverTaskRecord,
    dispatchAssignments: readonly DispatchAssignmentRecord[] = this
      .dispatchAssignments,
    driverTasks: readonly DriverTaskRecord[] = this.driverTasks,
  ): OwnedMobilityTripCompletedEvent | null {
    if (
      !order.tenantId ||
      order.serviceBucket !== "business_dispatch" ||
      !order.businessDispatchSubtype ||
      !task.completedAt
    ) {
      return null;
    }

    const grossEarning = task.fare ??
      order.quotedFare ?? {
        currency: PLATFORM_CURRENCY,
        amountMinor: 0,
      };
    const sandboxFulfillmentSegments = this.buildSandboxFulfillmentSegments(
      order,
      task,
      grossEarning,
      dispatchAssignments,
      driverTasks,
    );
    const sandboxBillingTreatment = this.buildSandboxBillingTreatment(
      order,
      task,
      grossEarning,
      sandboxFulfillmentSegments,
    );
    return {
      tenantId: order.tenantId,
      driverId: task.driverId,
      orderId: order.orderId,
      bookingId: order.bookingId,
      completedAt: task.completedAt,
      grossEarning: { ...grossEarning },
      orderSource: order.orderSource,
      serviceBucket: "business_dispatch",
      businessDispatchSubtype: order.businessDispatchSubtype,
      costCenterCode: order.costCenter,
      riderId: order.passenger.passengerId ?? null,
      partnerId: order.partnerId,
      partnerProgramId: order.partnerProgramId,
      partnerEntrySlug: order.partnerEntrySlug,
      eligibilityVerificationId: order.eligibilityVerificationId,
      issuerAuthorizationRef: order.issuerAuthorizationRef,
      benefitReference: order.benefitReference,
      serviceProduct: order.businessDispatchSubtype,
      tenantServiceProgramId: this.resolveTenantServiceProgramId(order),
      sourcePlatform:
        this.forwarderSourceMap.get(order.orderId) ?? order.orderSource,
      ...(sandboxFulfillmentSegments.length > 0
        ? { sandboxFulfillmentSegments }
        : {}),
      ...(sandboxBillingTreatment ? { sandboxBillingTreatment } : {}),
    };
  }

  private buildSandboxFulfillmentSegments(
    order: OwnedOrderRecord,
    completedTask: DriverTaskRecord,
    grossEarning: MoneyAmount,
    dispatchAssignments: readonly DispatchAssignmentRecord[] = this
      .dispatchAssignments,
    driverTasks: readonly DriverTaskRecord[] = this.driverTasks,
  ): FulfillmentSegmentRecord[] {
    const orderAssignments = dispatchAssignments
      .filter((assignment) => assignment.orderId === order.orderId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const bookingId = order.bookingId ?? order.orderId;
    const sandboxTripId = order.orderId;

    return orderAssignments.flatMap((assignment, index) => {
      const task = driverTasks.find(
        (candidate) => candidate.assignmentId === assignment.assignmentId,
      );
      const isAvVehicle = this.isSandboxAvVehicle(assignment.vehicleId);
      const taskIsCompleted = task?.taskId === completedTask.taskId;

      if (
        !isAvVehicle &&
        !taskIsCompleted &&
        assignment.status === "cancelled" &&
        task?.status !== "completed"
      ) {
        return [];
      }

      const segmentType = isAvVehicle ? "tesla_av" : "human_taxi";
      const segmentReason = isAvVehicle
        ? taskIsCompleted
          ? "sandbox_av_completed"
          : "sandbox_av_attempt"
        : order.complianceFlags.includes("sandbox_human_fallback")
          ? "roc_human_fallback"
          : "phase1_human_dispatch";
      const segmentCost =
        !isAvVehicle || taskIsCompleted ? { ...grossEarning } : null;

      return [
        {
          fulfillmentSegmentId: `segment-${order.orderId}-${index + 1}`,
          bookingId,
          orderId: order.orderId,
          sandboxTripId,
          segmentType,
          segmentReason,
          startedAt:
            task?.startedAt ??
            task?.acceptedAt ??
            assignment.acceptedAt ??
            assignment.createdAt,
          endedAt:
            task?.completedAt ??
            (assignment.status === "cancelled" ? assignment.updatedAt : null),
          vehicleId: assignment.vehicleId,
          vin: null,
          driverId: assignment.driverId,
          safetyOperatorId: isAvVehicle ? assignment.driverId : null,
          sourcePlatform:
            this.forwarderSourceMap.get(order.orderId) ?? order.orderSource,
          distanceKm: task?.actualDistanceKm ?? null,
          durationSeconds: task?.actualDurationSec ?? null,
          cost: segmentCost,
          evidenceReference: null,
          createdAt: assignment.createdAt,
        },
      ];
    });
  }

  private buildSandboxBillingTreatment(
    order: OwnedOrderRecord,
    completedTask: DriverTaskRecord,
    grossEarning: MoneyAmount,
    fulfillmentSegments: FulfillmentSegmentRecord[],
  ): SandboxBillingTreatmentRecord | null {
    const bookingId = order.bookingId ?? order.orderId;
    const currentTaskIsAv = this.isSandboxAvVehicle(completedTask.vehicleId);
    const previousAvSegment = fulfillmentSegments.find(
      (segment) =>
        segment.segmentType === "tesla_av" &&
        segment.vehicleId !== completedTask.vehicleId,
    );
    const humanFallbackApplied =
      order.complianceFlags.includes("sandbox_human_fallback") ||
      (!currentTaskIsAv && Boolean(previousAvSegment));

    if (!currentTaskIsAv && !humanFallbackApplied) {
      return null;
    }

    const fallbackPolicyResolution = humanFallbackApplied
      ? this.sandboxFallbackCostPolicyResolver.resolveHumanFallbackPolicy(
          order,
          completedTask.completedAt ?? null,
        )
      : null;
    const fallbackCostAbsorber =
      fallbackPolicyResolution?.fallbackCostAbsorber ?? null;
    const fallbackPolicyId = fallbackPolicyResolution?.fallbackPolicyId ?? null;
    const policyResolution =
      fallbackPolicyResolution?.policyResolution ?? "normal_av_no_fallback";
    const treatmentType = humanFallbackApplied
      ? fallbackCostAbsorber === "partner"
        ? "partner_program_adjusted"
        : fallbackCostAbsorber === "tenant_contract"
          ? "tenant_contract_adjusted"
          : "fallback_human"
      : "normal_av";
    const partnerCharge =
      humanFallbackApplied && fallbackCostAbsorber === "partner"
        ? { ...grossEarning }
        : null;
    const tenantCharge =
      humanFallbackApplied && fallbackCostAbsorber === "tenant_contract"
        ? { ...grossEarning }
        : null;
    const platformAbsorbed =
      humanFallbackApplied && fallbackCostAbsorber === "platform"
        ? { ...grossEarning }
        : null;

    return {
      sandboxBillingTreatmentId: `sandbox-billing-${order.orderId}`,
      bookingId,
      orderId: order.orderId,
      sandboxTripId: order.orderId,
      treatmentType,
      fallbackCostAbsorber,
      fallbackPolicyId,
      policyResolution,
      passengerExtraChargeAllowed: false,
      passengerExtraCharge: { currency: PLATFORM_CURRENCY, amountMinor: 0 },
      internalAvCost: currentTaskIsAv ? { ...grossEarning } : null,
      internalHumanFallbackCost: humanFallbackApplied
        ? { ...grossEarning }
        : null,
      partnerCharge,
      tenantCharge,
      platformAbsorbed,
      fallbackSurchargeApplied: false,
      treatmentSnapshot: {
        bookingId,
        orderId: order.orderId,
        fallbackCostAbsorber,
        fallbackPolicyId,
        policyResolution,
        fulfillmentMode: humanFallbackApplied
          ? previousAvSegment
            ? "mixed"
            : "human_fallback"
          : "tesla_av",
        customerFareMinor: grossEarning.amountMinor,
        customerFareCurrency: grossEarning.currency,
      },
      createdAt: completedTask.completedAt ?? new Date().toISOString(),
    };
  }

  private isSandboxAvVehicle(vehicleId: string | null | undefined) {
    return vehicleId?.startsWith("veh-av") ?? false;
  }

  private resolveTenantServiceProgramId(order: OwnedOrderRecord) {
    return order.partnerProgramId ?? DEFAULT_TENANT_SERVICE_PROGRAM_ID;
  }

  private async persistDriverCompletionOutbox(
    tx: OwnedMobilityQueryExecutor,
    input: {
      order: OwnedOrderRecord;
      dispatchJob: DispatchJobRecord;
      assignment: DispatchAssignmentRecord;
      task: DriverTaskRecord;
      requestId: string | null;
      certificateEvent: OwnedMobilityMultiTaxiTripCompletedEvent | null;
      quotaConsumption: TenantQuotaConsumptionCommitResult | null;
    },
  ) {
    const payloads = this.buildDriverCompletionOutboxPayloads(input);
    if (payloads.length === 0) {
      return;
    }
    const createdAt = input.order.updatedAt;
    const records: DriverCompletionOutboxRecord[] = payloads.map((payload) => ({
      outboxId: this.buildDriverCompletionOutboxId(
        input.task.taskId,
        payload.effectType,
      ),
      taskId: input.task.taskId,
      orderId: input.order.orderId,
      effectType: payload.effectType,
      requestId: input.requestId,
      payload: payload as unknown as Record<string, unknown>,
      status: "pending",
      attemptCount: 0,
      nextAttemptAt: createdAt,
      leaseToken: null,
      leasedUntil: null,
      lastError: null,
      createdAt,
      deliveredAt: null,
    }));
    if (this.ownedMobilityRepository?.persistDriverCompletionOutbox) {
      await this.ownedMobilityRepository.persistDriverCompletionOutbox(
        tx,
        records,
      );
    }
  }

  private buildDriverCompletionOutboxPayloads(input: {
    order: OwnedOrderRecord;
    dispatchJob: DispatchJobRecord;
    assignment: DispatchAssignmentRecord;
    task: DriverTaskRecord;
    requestId: string | null;
    certificateEvent: OwnedMobilityMultiTaxiTripCompletedEvent | null;
    quotaConsumption: TenantQuotaConsumptionCommitResult | null;
  }): DriverCompletionOutboxPayload[] {
    const payloads: DriverCompletionOutboxPayload[] = [];
    if (input.order.tenantId) {
      payloads.push({
        effectType: "tenant_order_completed_webhook",
        tenantId: input.order.tenantId,
        payload: this.buildTenantOrderWebhookPayload(
          input.order,
          "order.completed",
          input.order.updatedAt,
          {
            completedAt: input.task.completedAt,
            taskId: input.task.taskId,
            assignmentId: input.assignment.assignmentId,
          },
        ),
      });
    }

    const dispatchAssignments = [
      ...this.dispatchAssignments.filter(
        (assignment) =>
          assignment.assignmentId !== input.assignment.assignmentId,
      ),
      { ...input.assignment },
    ];
    const driverTasks = [
      ...this.driverTasks.filter((task) => task.taskId !== input.task.taskId),
      this.cloneTask(input.task),
    ];
    const tripCompletedEvent = this.buildCompletedTripSettlementEvent(
      input.order,
      input.task,
      dispatchAssignments,
      driverTasks,
    );
    if (tripCompletedEvent) {
      payloads.push({
        effectType: "owned_mobility_trip_completed",
        event: tripCompletedEvent,
      });
    }

    if (input.certificateEvent) {
      payloads.push({
        effectType: "multi_taxi_certificate",
        event: input.certificateEvent,
      });
    }

    const completionAuditOutboxId = this.buildDriverCompletionOutboxId(
      input.task.taskId,
      "completion_audit_bundle",
    );
    const completionAudit: AuditEntryInput = {
      actorId: input.task.driverId,
      actorType: "ops_user",
      tenantId: null,
      moduleName: "driver-task",
      actionName: "complete_trip",
      resourceType: "driver_task",
      resourceId: input.task.taskId,
      newValuesSummary: {
        status: input.task.status,
        completedAt: input.task.completedAt,
      },
    };
    const completionAudits: AuditEntryInput[] = [
      completionAudit,
      ...((input.quotaConsumption?.auditEntries ?? []).map((entry) =>
        structuredClone(entry),
      ) as AuditEntryInput[]),
    ].map((entry, index) => ({
      ...structuredClone(entry),
      auditId: generateDeterministicUuid(
        "driver_completion_outbox_audit",
        `${completionAuditOutboxId}:${index}`,
      ),
    }));

    payloads.push({
      effectType: "completion_audit_bundle",
      audits: completionAudits,
      requestId: input.requestId,
    });

    const driverTaskUpdatedOutboxId = this.buildDriverCompletionOutboxId(
      input.task.taskId,
      "driver_task_updated",
    );
    payloads.push({
      effectType: "driver_task_updated",
      task: this.cloneTask(input.task),
      order: this.cloneOrder(input.order),
      requestId: input.requestId,
      eventId: generateDeterministicUuid(
        "driver_completion_outbox_event",
        `${driverTaskUpdatedOutboxId}:driver_task_updated`,
      ),
      correlationId: generateDeterministicUuid(
        "driver_completion_outbox_correlation",
        driverTaskUpdatedOutboxId,
      ),
    });

    const opsDispatchJobUpdatedOutboxId = this.buildDriverCompletionOutboxId(
      input.task.taskId,
      "ops_dispatch_job_updated",
    );
    payloads.push({
      effectType: "ops_dispatch_job_updated",
      orderId: input.order.orderId,
      dispatchJob: structuredClone(input.dispatchJob),
      requestId: input.requestId,
      eventId: generateDeterministicUuid(
        "driver_completion_outbox_event",
        `${opsDispatchJobUpdatedOutboxId}:ops_dispatch_job_updated`,
      ),
      correlationId: generateDeterministicUuid(
        "driver_completion_outbox_correlation",
        opsDispatchJobUpdatedOutboxId,
      ),
    });

    return payloads;
  }

  private buildDriverCompletionOutboxId(
    taskId: string,
    effectType: DriverCompletionOutboxEffectType,
  ) {
    const digest = createHash("sha256")
      .update(`driver-completion-outbox:${taskId}:${effectType}`)
      .digest("hex")
      .slice(0, 32)
      .split("");
    digest[12] = "5";
    digest[16] = ((parseInt(digest[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
    return [
      digest.slice(0, 8).join(""),
      digest.slice(8, 12).join(""),
      digest.slice(12, 16).join(""),
      digest.slice(16, 20).join(""),
      digest.slice(20, 32).join(""),
    ].join("-");
  }

  private async listDispatchSweepCandidates() {
    // Discover committed work from every instance without replacing a
    // projection that may have other local writes in flight.
    if (this.ownedMobilityRepository?.isEnabled()) {
      const pending =
        await this.ownedMobilityRepository.listDispatchSweepCandidates();
      // Keep local reservation wake-ups as hints. The escalation transaction
      // rechecks the current hold, including concurrent cancellations.
      const holds = new Map<string, OwnedOrderRecord>();
      for (const order of this.orders) {
        if (
          order.dispatchSemantics === "reservation" &&
          order.status === "redispatch_required"
        ) {
          holds.set(order.orderId, order);
        }
      }
      for (const order of pending.orders) holds.set(order.orderId, order);
      return { ...pending, orders: [...holds.values()] };
    }
    return {
      dispatchJobs: this.dispatchJobs,
      dispatchAssignments: this.dispatchAssignments,
      orders: this.orders,
    };
  }

  private getDispatchMatchingTimeoutMs(): number {
    const envVal = process.env.DISPATCH_MATCHING_TIMEOUT_MS;
    if (envVal !== undefined && envVal !== "") {
      const parsed = Number(envVal);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return DISPATCH_MATCHING_TIMEOUT_DEFAULT_MS;
  }

  private startDispatchSchedulerPolling() {
    if (this.dispatchSchedulerSweepTimer) {
      return;
    }
    this.dispatchSchedulerSweepTimer = setInterval(() => {
      void this.runDispatchSchedulerSweep().catch((error) => {
        this.logger.error(
          `Dispatch scheduler sweep tick failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }, DISPATCH_SCHEDULER_SWEEP_INTERVAL_MS);
    this.dispatchSchedulerSweepTimer.unref?.();
  }

  private async expireScheduledAssignment(
    assignment: DispatchAssignmentRecord,
  ) {
    const { orderId, assignmentId, assignmentVersion } = assignment;
    // The autonomous executor needs the order, prior offers and supply
    // before it can retry. These may all be new to this instance.
    if (assignmentVersion && assignmentVersion > 0) {
      await this.prepareOrderAction({ orderId });
      if (this.isAutomaticOwnedOffer(assignment)) {
        const result =
          await this.getAutonomousDispatchExecutor().handleOfferTimeout({
            orderId,
            targetJobId: assignment.dispatchJobId,
            targetAssignmentId: assignmentId,
            round: assignmentVersion,
            assignmentVersion,
            acceptanceDeadline: assignment.acceptanceDeadline!,
          });
        return result.outcome === "timed_out_and_retried";
      }
    }
    const result = await this.handleDispatchTimeout(
      orderId,
      "acceptance_timeout",
      undefined,
      { targetAssignmentId: assignmentId },
    );
    return result.escalationAction !== "superseded";
  }

  private reportDispatchSchedulerSweepFailure(
    error: unknown,
    phase:
      | "matching_timeout"
      | "acceptance_timeout"
      | "reservation_hold_escalation",
    orderId: string,
  ) {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error(
      `Dispatch scheduler sweep failed for order ${orderId} during ${phase}: ${message}`,
    );
    const tenantId =
      this.orders.find((candidateOrder) => candidateOrder.orderId === orderId)
        ?.tenantId ?? null;
    try {
      this.auditNotificationService.recordNotification({
        tenantId,
        channel: "ops_notice",
        title: "Dispatch scheduler sweep failure",
        message: `Automatic ${phase} failed for order ${orderId}: ${message}`,
        status: "unread",
      });
    } catch (notifyError) {
      this.logger.error(
        `Failed to record dispatch scheduler failure notification: ${
          notifyError instanceof Error
            ? notifyError.message
            : String(notifyError)
        }`,
      );
    }
  }

  // Real background trigger for dispatch-timeout and reservation-hold
  // escalation (SR-DISPATCH-SCHEDULER-001). Re-derives its work from current
  // state on every call rather than tracking "already handled" bookkeeping
  // of its own, which is what makes it safe to call again after a restart or
  // from more than one concurrently running instance: every mutation below
  // (`handleDispatchTimeout`, `dispatchOrder`) re-validates the record it is
  // about to change and is a safe no-op ("superseded", or simply no matching
  // candidate left) if another call already resolved it first.
  //
  // Accepts an explicit `now` so tests can exercise "N minutes later"
  // deterministically instead of depending on real wall-clock timers.
  async runDispatchSchedulerSweep(now: Date = new Date()): Promise<{
    skipped: boolean;
    matchingTimeouts: number;
    acceptanceTimeouts: number;
    reservationHoldEscalations: number;
    failures: number;
  }> {
    const summary = {
      skipped: false,
      matchingTimeouts: 0,
      acceptanceTimeouts: 0,
      reservationHoldEscalations: 0,
      failures: 0,
    };

    if (this.dispatchSchedulerSweepRunning) {
      summary.skipped = true;
      return summary;
    }

    this.dispatchSchedulerSweepRunning = true;
    try {
      const nowMs = now.getTime();
      const matchingTimeoutMs = this.getDispatchMatchingTimeoutMs();

      const pending = await this.listDispatchSweepCandidates();
      const overdueMatchingJobs = pending.dispatchJobs.filter(
        (job) =>
          job.status === "matching" &&
          nowMs - Date.parse(job.createdAt) > matchingTimeoutMs,
      );
      for (const job of overdueMatchingJobs) {
        try {
          const result = await this.handleDispatchTimeout(
            job.orderId,
            "matching_timeout",
            undefined,
            {
              matchingTimer: {
                jobId: job.dispatchJobId,
                cutoffMs: nowMs - matchingTimeoutMs,
              },
            },
          );
          // "superseded" means something else (an accept, a fresh dispatch,
          // another sweep tick) already resolved this before this call ran --
          // a safe no-op, not a real timeout, so it must not be counted as one.
          if (result.escalationAction !== "superseded") {
            summary.matchingTimeouts += 1;
          }
        } catch (error) {
          // The locked read detected a different job or assignment while
          // acquiring locks. The selected timer has been superseded.
          if (
            error instanceof OwnedOrderVersionConflictError &&
            error.orderId === job.orderId
          )
            continue;
          summary.failures += 1;
          this.reportDispatchSchedulerSweepFailure(
            error,
            "matching_timeout",
            job.orderId,
          );
        }
      }

      const overdueAssignments = pending.dispatchAssignments.filter(
        (assignment) =>
          assignment.status === "assigned" &&
          !!assignment.acceptanceDeadline &&
          nowMs > Date.parse(assignment.acceptanceDeadline),
      );
      for (const assignment of overdueAssignments) {
        try {
          if (await this.expireScheduledAssignment(assignment)) {
            summary.acceptanceTimeouts += 1;
          }
        } catch (error) {
          if (
            error instanceof OwnedOrderVersionConflictError &&
            error.orderId === assignment.orderId
          )
            continue;
          summary.failures += 1;
          this.reportDispatchSchedulerSweepFailure(
            error,
            "acceptance_timeout",
            assignment.orderId,
          );
        }
      }

      const nowIso = now.toISOString();
      const staleReservationHolds = pending.orders.filter(
        (order) =>
          order.dispatchSemantics === "reservation" &&
          order.status === "redispatch_required" &&
          this.isWithinConfirmationWindow(order, nowIso),
      );
      for (const order of staleReservationHolds) {
        try {
          if (await this.escalateReservationHoldRequired(order.orderId, now)) {
            summary.reservationHoldEscalations += 1;
          }
        } catch (error) {
          summary.failures += 1;
          this.reportDispatchSchedulerSweepFailure(
            error,
            "reservation_hold_escalation",
            order.orderId,
          );
        }
      }
    } finally {
      this.dispatchSchedulerSweepRunning = false;
    }

    return summary;
  }

  private async escalateReservationHoldRequired(
    orderId: string,
    now: Date,
  ): Promise<boolean> {
    const prepare = (order: OwnedOrderRecord) => {
      if (
        order.dispatchSemantics !== "reservation" ||
        order.status !== "redispatch_required" ||
        !this.isWithinConfirmationWindow(order, now.toISOString())
      )
        return null;
      return this.prepareDispatchOrder(this.cloneOrder(order), {
        mode: "auto",
      });
    };
    const repository = this.ownedMobilityRepository;
    if (repository?.isEnabled()) {
      await Promise.all([...this.pendingWorkflowWrites]);
      const prepared = await repository.withTransaction(async (tx) => {
        // Reuse the existing assignment -> task -> order lock/current-row
        // fence. A stale warm replica must not reopen an accepted/newer round.
        const current = await repository.loadOrderCancellationForUpdate(
          tx,
          orderId,
        );
        if (
          !current ||
          current.assignment ||
          current.dispatchJobs.some((job) =>
            ["matching", "reserved", "assigned"].includes(job.status),
          )
        )
          return null;
        const pending = await prepare(current.order);
        if (pending) await repository.persistOrderWorkflow(tx, pending.changes);
        return pending;
      });
      if (!prepared) return false;
      prepared.apply();
      return true;
    }
    const guard = this.dispatchGuard(this.requireOrder(orderId));
    const prepared = await prepare(this.requireOrder(orderId));
    if (!prepared) return false;
    guard();
    await this.persistChangesRequired(
      prepared.changes,
      "reservation_hold_escalation",
    );
    guard();
    prepared.apply();
    return true;
  }

  private startDriverCompletionOutboxRecoveryPolling() {
    if (
      this.driverCompletionRecoveryTimer ||
      !this.ownedMobilityRepository?.isEnabled() ||
      !(
        "claimNextRecoverableDriverCompletionOutbox" in
        this.ownedMobilityRepository
      )
    ) {
      return;
    }

    this.driverCompletionRecoveryTimer = setInterval(() => {
      this.triggerDriverCompletionOutboxDispatch();
    }, DRIVER_COMPLETION_OUTBOX_RECOVERY_POLL_MS);
    this.driverCompletionRecoveryTimer.unref?.();
  }

  private triggerDriverCompletionOutboxDispatch() {
    if (
      this.driverCompletionOutboxStopping ||
      !this.ownedMobilityRepository?.isEnabled() ||
      !(
        "claimNextRecoverableDriverCompletionOutbox" in
        this.ownedMobilityRepository
      )
    ) {
      return;
    }

    this.driverCompletionOutboxDrainRequested = true;
    if (this.driverCompletionOutboxDrainPromise) {
      return;
    }

    const drain = this.drainDriverCompletionOutbox();
    this.driverCompletionOutboxDrainPromise = drain;
    void drain.finally(() => {
      if (this.driverCompletionOutboxDrainPromise !== drain) {
        return;
      }
      this.driverCompletionOutboxDrainPromise = null;
      if (
        this.driverCompletionOutboxDrainRequested &&
        !this.driverCompletionOutboxStopping
      ) {
        this.triggerDriverCompletionOutboxDispatch();
      }
    });
  }

  private async drainDriverCompletionOutbox() {
    try {
      while (!this.driverCompletionOutboxStopping) {
        this.driverCompletionOutboxDrainRequested = false;
        let claimedCount = 0;
        while (
          claimedCount < DRIVER_COMPLETION_OUTBOX_RECOVERY_BATCH_SIZE &&
          !this.driverCompletionOutboxStopping
        ) {
          const now = new Date();
          const leaseToken = randomUUID();
          const leasedUntil = new Date(
            now.getTime() + DRIVER_COMPLETION_OUTBOX_LEASE_MS,
          ).toISOString();
          const claimed = await this.ownedMobilityRepository!.withTransaction(
            (tx) =>
              this.ownedMobilityRepository!.claimNextRecoverableDriverCompletionOutbox(
                tx,
                leaseToken,
                leasedUntil,
                now.toISOString(),
                DRIVER_COMPLETION_OUTBOX_MAX_ATTEMPTS,
              ),
          );
          if (!claimed) {
            break;
          }
          claimedCount += 1;
          await this.handleClaimedDriverCompletionOutbox(claimed, leaseToken);
        }

        if (this.driverCompletionOutboxStopping) {
          return;
        }
        if (claimedCount === DRIVER_COMPLETION_OUTBOX_RECOVERY_BATCH_SIZE) {
          this.driverCompletionOutboxDrainRequested = true;
          await Promise.resolve();
        }
        if (!this.driverCompletionOutboxDrainRequested) {
          return;
        }
      }
    } catch (error) {
      this.logger.warn(
        `Driver completion outbox drain failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async handleClaimedDriverCompletionOutbox(
    claimed: DriverCompletionOutboxClaimResult,
    leaseToken: string,
  ) {
    if (claimed.action === "dead_letter") {
      // A dead letter is a trip-completion effect that has permanently failed.
      // This used to be a log line and nothing else: no audit record, no
      // operator surface, no endpoint that lists them. A failure recorded
      // somewhere nobody reads is operationally the same as one never recorded,
      // and the thing that failed here is the completion of a real trip.
      //
      // The audit log is the surface that already exists for this: immutable at
      // the database level since V0080, retained 730 days, and queryable by
      // platform and ops through `GET audit-logs`.
      this.logger.warn(
        `Driver completion outbox dead-lettered after lease recovery for ${claimed.record.effectType} on task ${claimed.record.taskId}.`,
      );
      await this.recordAudit({
        actorId: null,
        actorType: "system",
        tenantId: null,
        moduleName: "owned-mobility",
        actionName: "driver_completion_outbox_dead_lettered",
        resourceType: "driver_completion_outbox",
        resourceId: claimed.record.outboxId ?? claimed.record.taskId,
        newValuesSummary: {
          taskId: claimed.record.taskId,
          effectType: claimed.record.effectType,
          attemptCount: claimed.record.attemptCount ?? null,
          status: "dead_letter",
        },
      });
      return;
    }

    await this.dispatchClaimedDriverCompletionOutbox(
      claimed.record,
      leaseToken,
    );
  }

  private async dispatchClaimedDriverCompletionOutbox(
    claimed: DriverCompletionOutboxRecord,
    leaseToken: string,
  ) {
    try {
      await this.executeDriverCompletionOutboxEffect(claimed);
      const delivered = await this.ownedMobilityRepository!.withTransaction(
        (tx) =>
          this.ownedMobilityRepository!.markDriverCompletionOutboxDelivered(
            tx,
            claimed.outboxId,
            leaseToken,
            new Date().toISOString(),
          ),
      );
      if (!delivered) {
        this.logger.warn(
          `Driver completion outbox acknowledgement lost its lease for ${claimed.effectType} on task ${claimed.taskId}.`,
        );
      }
    } catch (error) {
      const retryAt = new Date(
        Date.now() + DRIVER_COMPLETION_OUTBOX_RETRY_MS,
      ).toISOString();
      const detail = error instanceof Error ? error.message : String(error);
      const released = await this.ownedMobilityRepository!.withTransaction(
        (tx) =>
          this.ownedMobilityRepository!.releaseDriverCompletionOutbox(
            tx,
            claimed.outboxId,
            leaseToken,
            retryAt,
            DRIVER_COMPLETION_OUTBOX_MAX_ATTEMPTS,
            detail,
          ),
      );
      if (!released) {
        this.logger.warn(
          `Driver completion outbox retry release lost its lease for ${claimed.effectType} on task ${claimed.taskId}: ${detail}`,
        );
        return;
      }
      this.logger.warn(
        `Driver completion outbox delivery failed for ${claimed.effectType} on task ${claimed.taskId}: ${detail}`,
      );
    }
  }

  private async executeDriverCompletionOutboxEffect(
    outbox: DriverCompletionOutboxRecord,
  ) {
    switch (outbox.effectType as DriverCompletionOutboxEffectType) {
      case "tenant_order_completed_webhook": {
        const payload = outbox.payload as Extract<
          DriverCompletionOutboxPayload,
          { effectType: "tenant_order_completed_webhook" }
        >;
        if (!this.tenantPartnerService) {
          throw new Error("Tenant partner webhook service unavailable.");
        }
        await this.tenantPartnerService.publishWebhookEvent(payload.tenantId, {
          ...payload.payload,
          outboxKey: outbox.outboxId,
        });
        return;
      }
      case "owned_mobility_trip_completed": {
        const payload = outbox.payload as Extract<
          DriverCompletionOutboxPayload,
          { effectType: "owned_mobility_trip_completed" }
        >;
        if (!this.eventEmitter) {
          throw new Error(
            "Owned mobility completion event emitter unavailable.",
          );
        }
        if (
          this.eventEmitter.listenerCount(
            OWNED_MOBILITY_TRIP_COMPLETED_EVENT,
          ) === 0
        ) {
          throw new Error(
            "Owned mobility trip completion listener is missing or unavailable.",
          );
        }
        const results = await this.eventEmitter.emitAsync(
          OWNED_MOBILITY_TRIP_COMPLETED_EVENT,
          payload.event,
        );
        if (!results || results.length === 0) {
          throw new Error(
            "Owned mobility trip completion emission yielded no listener execution.",
          );
        }
        return;
      }
      case "multi_taxi_certificate": {
        const payload = outbox.payload as Extract<
          DriverCompletionOutboxPayload,
          { effectType: "multi_taxi_certificate" }
        >;
        await this.publishMultiTaxiCertificateEvent(payload.event);
        return;
      }
      case "completion_audit_bundle": {
        const payload = outbox.payload as unknown as Extract<
          DriverCompletionOutboxPayload,
          { effectType: "completion_audit_bundle" }
        >;
        if (
          !this.auditNotificationService ||
          (typeof this.auditNotificationService.recordAuditLogAsync !==
            "function" &&
            typeof this.auditNotificationService.recordAuditLog !== "function")
        ) {
          throw new Error("Completion audit publisher unavailable.");
        }
        if (!Array.isArray(payload.audits) || payload.audits.length === 0) {
          throw new Error("Completion audit bundle is empty or invalid.");
        }
        for (const [index, audit] of payload.audits.entries()) {
          if (!audit.auditId) {
            throw new Error(
              `Completion audit ${index} is missing its durable auditId.`,
            );
          }
          await this.recordAudit(
            structuredClone(audit),
            payload.requestId ?? outbox.requestId ?? outbox.outboxId,
          );
        }
        return;
      }
      case "driver_task_updated": {
        const payload = outbox.payload as unknown as Extract<
          DriverCompletionOutboxPayload,
          { effectType: "driver_task_updated" }
        >;
        if (
          !this.ownedMobilityTaskEventsService ||
          typeof this.ownedMobilityTaskEventsService.publishTaskUpdated !==
            "function"
        ) {
          throw new Error("Driver task event publisher unavailable.");
        }
        if (!payload.eventId || !payload.correlationId) {
          throw new Error("Driver task event identity is missing.");
        }
        await this.ownedMobilityTaskEventsService.publishTaskUpdated(
          this.cloneTask(payload.task),
          this.cloneOrder(payload.order),
          payload.requestId ?? outbox.requestId ?? undefined,
          {
            eventId: payload.eventId,
            correlationId: payload.correlationId,
          },
        );
        return;
      }
      case "ops_dispatch_job_updated": {
        const payload = outbox.payload as unknown as Extract<
          DriverCompletionOutboxPayload,
          { effectType: "ops_dispatch_job_updated" }
        >;
        if (
          !this.opsDispatchEventsService ||
          typeof this.opsDispatchEventsService.publishDispatchJobUpdated !==
            "function"
        ) {
          throw new Error("Ops dispatch event publisher unavailable.");
        }
        if (!payload.dispatchJob) {
          throw new Error("Ops dispatch job snapshot is missing.");
        }
        if (!payload.eventId || !payload.correlationId) {
          throw new Error("Ops dispatch event identity is missing.");
        }
        await this.opsDispatchEventsService.publishDispatchJobUpdated(
          payload.orderId,
          structuredClone(payload.dispatchJob),
          payload.requestId ?? outbox.requestId ?? undefined,
          {
            eventId: payload.eventId,
            correlationId: payload.correlationId,
          },
        );
        return;
      }
      default:
        throw new Error(`Unsupported driver completion outbox effect.`);
    }
  }

  private async publishMultiTaxiCertificateEvent(
    certificateEvent: OwnedMobilityMultiTaxiTripCompletedEvent,
  ): Promise<void> {
    if (!this.eventEmitter) {
      throw new Error("Multi-taxi certificate event emitter unavailable.");
    }
    if (
      this.eventEmitter.listenerCount(
        OWNED_MOBILITY_MULTI_TAXI_TRIP_COMPLETED_EVENT,
      ) === 0
    ) {
      throw new Error(
        "Multi-taxi certificate listener is missing or unavailable.",
      );
    }
    const results = await this.eventEmitter.emitAsync(
      OWNED_MOBILITY_MULTI_TAXI_TRIP_COMPLETED_EVENT,
      certificateEvent,
    );
    if (!results || results.length === 0) {
      throw new Error(
        "Multi-taxi certificate emission yielded no listener execution.",
      );
    }
  }

  private async publishTenantOrderWebhook(
    order: OwnedOrderRecord,
    eventType: "order.created" | "order.cancelled" | "order.completed",
    occurredAt: string,
    extraData: Record<string, unknown> = {},
    outboxKey?: string,
  ): Promise<void> {
    if (!order.tenantId || !this.tenantPartnerService) {
      return;
    }

    await this.tenantPartnerService.publishWebhookEvent(order.tenantId, {
      ...this.buildTenantOrderWebhookPayload(
        order,
        eventType,
        occurredAt,
        extraData,
      ),
      outboxKey: outboxKey ?? `order_${order.orderId}_${eventType}`,
    });
  }

  private buildTenantOrderWebhookPayload(
    order: OwnedOrderRecord,
    eventType: "order.created" | "order.cancelled" | "order.completed",
    occurredAt: string,
    extraData: Record<string, unknown> = {},
  ) {
    return {
      eventType,
      occurredAt,
      data: {
        orderId: order.orderId,
        orderNo: order.orderNo,
        bookingId: order.bookingId,
        bookingType: order.bookingType,
        orderStatus: order.status,
        serviceBucket: order.serviceBucket,
        dispatchSemantics: order.dispatchSemantics,
        businessDispatchSubtype: order.businessDispatchSubtype,
        reservationWindowStart: order.reservationWindowStart,
        reservationWindowEnd: order.reservationWindowEnd,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        ...extraData,
      },
    };
  }

  private nextOrderNo() {
    return `O-${randomUUID()}`;
  }

  private nextAttemptSequence(dispatchJobId: string) {
    const count = this.dispatchAttempts.filter(
      (attempt) => attempt.dispatchJobId === dispatchJobId,
    ).length;
    return count + 1;
  }

  private assertAddress(address: string, field: string) {
    if (!(address ?? "").trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "ADDRESS_UNRESOLVABLE",
        "Pickup address cannot be resolved.",
        {
          field,
        },
      );
    }
  }

  private assertNonBlank(value: string, field: string) {
    if (!(value ?? "").trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        `${field} is required.`,
        {
          field,
        },
      );
    }
  }

  private requireNonBlankText(value: string, field: string) {
    // Guard against a missing field: value.trim() on undefined threw a
    // TypeError -> 500. Normalize so the blank check returns a clean 400.
    const normalized = (value ?? "").trim();
    if (!normalized) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        `${field} is required.`,
        {
          field,
        },
      );
    }

    return normalized;
  }

  private assertTenantChannelCannotSetQuotedFare(
    command:
      | Pick<CreateTenantBookingCommand, "quotedFare" | "quotedFareRuleVersion">
      | Pick<
          UpdateTenantBookingCommand,
          "quotedFare" | "quotedFareRuleVersion"
        >,
    identity?: BootstrapRequestIdentity | null,
  ) {
    if (
      command.quotedFare === undefined &&
      command.quotedFareRuleVersion === undefined
    ) {
      return;
    }

    throw new ApiRequestError(
      identity?.actorType === "partner_api_key"
        ? HttpStatus.FORBIDDEN
        : HttpStatus.BAD_REQUEST,
      "PRICING_AUTHORITY_FORBIDDEN",
      "Tenant and partner booking channels cannot set quoted fare directly.",
      {
        actorType: identity?.actorType ?? null,
        canonicalSource: "platform_pricing_rule",
      },
    );
  }

  private requireManualFareOverrideActor(
    identity?: BootstrapRequestIdentity | null,
  ) {
    if (
      identity?.actorId &&
      (identity.actorType === "platform_admin" ||
        identity.actorType === "ops_user")
    ) {
      return {
        actorId: identity.actorId,
        actorType: identity.actorType,
      } as const;
    }

    throw new ApiRequestError(
      HttpStatus.FORBIDDEN,
      "MANUAL_FARE_OVERRIDE_FORBIDDEN",
      "Manual fare override requires a platform_admin or ops_user identity.",
    );
  }

  private requireExceptionHoldActor(
    identity?: BootstrapRequestIdentity | null,
    operatorId?: string | null,
  ) {
    if (
      identity?.actorId &&
      (identity.actorType === "platform_admin" ||
        identity.actorType === "ops_user")
    ) {
      if (operatorId?.trim() && operatorId.trim() !== identity.actorId.trim()) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "EXCEPTION_HOLD_OPERATOR_MISMATCH",
          "operatorId must match the authenticated actor.",
          {
            operatorId,
            actorId: identity.actorId,
          },
        );
      }

      return {
        actorId: identity.actorId,
        actorType: identity.actorType,
      } as const;
    }

    throw new ApiRequestError(
      HttpStatus.FORBIDDEN,
      "EXCEPTION_HOLD_OVERRIDE_FORBIDDEN",
      "Exception hold release requires an ops_user or platform_admin identity.",
    );
  }

  private assertCompletionProofPhotos(photos: string[]) {
    if (photos.length > MAX_COMPLETION_PROOF_PHOTO_COUNT) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PHOTO_LIMIT_EXCEEDED",
        "Completion proof exceeds the maximum allowed photo count.",
        {
          maxPhotoCount: MAX_COMPLETION_PROOF_PHOTO_COUNT,
        },
      );
    }

    photos.forEach((photo, index) => {
      const payload = this.parseProofPhotoPayload(photo, index);
      const photoSizeBytes = Buffer.from(payload, "base64").byteLength;

      if (photoSizeBytes > MAX_COMPLETION_PROOF_PHOTO_BYTES) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "PROOF_PHOTO_TOO_LARGE",
          "Completion proof photo exceeds the maximum allowed size.",
          {
            photoIndex: index,
            maxPhotoSizeBytes: MAX_COMPLETION_PROOF_PHOTO_BYTES,
          },
        );
      }
    });
  }

  private parseProofPhotoPayload(photo: string, index: number) {
    const trimmed = photo.trim();
    const payload = trimmed.replace(BASE64_DATA_URL_PREFIX, "");

    if (!payload || !BASE64_PAYLOAD_PATTERN.test(payload)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_PROOF_PHOTO",
        "Completion proof photo must be a valid base64 string.",
        {
          photoIndex: index,
        },
      );
    }

    return payload;
  }

  private assertBookingLeadTime(reservationWindowStart?: string | null) {
    if (!reservationWindowStart || typeof reservationWindowStart !== "string") {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "RESERVATION_WINDOW_START_REQUIRED",
        "reservationWindowStart is required.",
      );
    }
    const requestedPickupMs = Date.parse(reservationWindowStart);
    if (Number.isNaN(requestedPickupMs)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_RESERVATION_WINDOW_START",
        "reservationWindowStart must be a valid ISO-8601 date string.",
      );
    }
    const minLeadTimeMinutes = this.getMinLeadTimeMinutes();
    const minAllowedPickupMs = Date.now() + minLeadTimeMinutes * 60 * 1000;
    if (requestedPickupMs < minAllowedPickupMs) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "TOO_SOON_TO_BOOK",
        `A tenant booking requires at least ${minLeadTimeMinutes} minutes advance notice.`,
        {
          requestedPickupAt: reservationWindowStart,
          reservationWindowStart,
          minLeadTimeMinutes,
          minimumAllowedPickupAt: new Date(minAllowedPickupMs).toISOString(),
        },
      );
    }
  }

  private assertBookingRules(
    businessDispatchSubtype: NonNullable<
      OwnedOrderRecord["businessDispatchSubtype"]
    >,
    direction?: "pickup" | "dropoff" | null,
    flightNo?: string | null,
    requireAirportDirection = true,
  ) {
    if (
      businessDispatchSubtype === "credit_card_airport_transfer" &&
      requireAirportDirection &&
      direction !== "pickup" &&
      direction !== "dropoff"
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VALIDATION_ERROR",
        "Airport transfer direction must be pickup or dropoff.",
        { field: "direction" },
      );
    }
    if (
      businessDispatchSubtype === "credit_card_airport_transfer" &&
      direction === "pickup" &&
      !flightNo?.trim()
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FLIGHT_NO_REQUIRED",
        "Flight number is required for airport pickup bookings.",
        {
          businessDispatchSubtype,
          direction,
        },
      );
    }
  }

  private assertRuntimeProfileAllowances(
    command: object,
    runtimeProfileCodeHeader?: string,
  ) {
    const commandProfile =
      "runtimeProfileCode" in command &&
      typeof command.runtimeProfileCode === "string"
        ? command.runtimeProfileCode
        : null;
    if (commandProfile || runtimeProfileCodeHeader?.trim()) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PUBLIC_RUNTIME_PROFILE_OVERRIDE_FORBIDDEN",
        "Runtime profile is resolved by the server route and cannot be supplied by a public request.",
      );
    }
  }

  private assertNoCanonicalMultiTaxiContextOverrides(command: object) {
    const forbiddenFields = [
      "runtimeProfileCode",
      "serviceProductCode",
      "acquisitionMode",
      "operatingAuthorizationId",
      "queueMode",
    ] as const;

    for (const field of forbiddenFields) {
      if (field in command) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "MULTI_TAXI_CANONICAL_CONTEXT_OVERRIDE_FORBIDDEN",
          "Multi-taxi canonical runtime context is resolved by the server and may not be supplied by the client.",
          { field },
        );
      }
    }
  }

  private requireIsoTimestamp(value: string, field: string) {
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_TIMESTAMP",
        `${field} must be an ISO-8601 timestamp.`,
        { field },
      );
    }
    return new Date(timestamp).toISOString();
  }

  private assertQueuePolicy(context: QueueRuntimeContext) {
    if (
      context.runtimeProfileCode === "multi_taxi_direct" &&
      context.queueMode !== "virtual_matching"
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "MULTI_TAXI_QUEUE_MODE_FORBIDDEN",
        "Multi-taxi direct may use virtual matching but may not use physical-rank or taxi-stand queues.",
        {
          runtimeProfileCode: context.runtimeProfileCode,
          queueMode: context.queueMode,
        },
      );
    }

    const allowedModes = this.profileQueuePolicies.get(
      context.runtimeProfileCode,
    );
    if (allowedModes && !allowedModes.has(context.queueMode)) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "QUEUE_MODE_NOT_ALLOWED",
        `Queue mode ${context.queueMode} is not allowed for profile ${context.runtimeProfileCode}.`,
        {
          runtimeProfileCode: context.runtimeProfileCode,
          queueMode: context.queueMode,
          allowedQueueModes: Array.from(allowedModes),
        },
      );
    }
  }

  private assertQueueEligibility(
    vehicleId: string,
    context: QueueRuntimeContext,
    requestId?: string,
  ) {
    this.assertQueuePolicy(context);
    if (
      context.runtimeProfileCode === "multi_taxi_direct" &&
      !context.operatingAuthorizationId
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "MULTI_TAXI_AUTHORIZATION_REQUIRED",
        "Multi-taxi queue eligibility requires a server-resolved operating authorization.",
        { vehicleId },
      );
    }

    if (
      context.operatingAuthorizationId &&
      typeof this.regulatoryRegistryService
        .evaluateVehicleOperatorExclusivity === "function"
    ) {
      const exclusivityDecision =
        this.regulatoryRegistryService.evaluateVehicleOperatorExclusivity(
          vehicleId,
          {
            operatingAuthorizationId: context.operatingAuthorizationId,
            auditRefusal: true,
            ...(requestId ? { requestId } : {}),
          },
        );
      if (!exclusivityDecision.allowed) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          exclusivityDecision.reasonCode === "exclusivity_other_operator"
            ? "QUEUE_VEHICLE_EXCLUSIVITY_OTHER_OPERATOR"
            : "QUEUE_VEHICLE_EXCLUSIVITY_OPERATOR_UNBOUND",
          exclusivityDecision.reasonCode === "exclusivity_other_operator"
            ? "Vehicle is exclusively bound to another operator and cannot check in under this operating authorization."
            : "Vehicle exclusivity declaration is not yet bound to an operator ID.",
          {
            vehicleId,
            operatingAuthorizationId: context.operatingAuthorizationId,
            reasonCode: exclusivityDecision.reasonCode,
            reasonCodes: exclusivityDecision.reasonCode
              ? [exclusivityDecision.reasonCode]
              : [],
            requestingOperatorId: exclusivityDecision.requestingOperatorId,
            boundOperatorId: exclusivityDecision.boundOperatorId,
            evaluatedAt: exclusivityDecision.evaluatedAt,
          },
        );
      }
    }

    if (
      !(context.operatingAuthorizationId
        ? this.regulatoryRegistryService.getVehicleDispatchability(
            vehicleId,
            "standard_taxi",
            {
              operatingAuthorizationId: context.operatingAuthorizationId,
              auditRefusal: true,
              ...(requestId ? { requestId } : {}),
            },
          )
        : this.regulatoryRegistryService.getVehicleDispatchability(
            vehicleId,
            "standard_taxi",
          ))
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "VEHICLE_NOT_DISPATCHABLE",
        "Vehicle is not eligible for queue check-in.",
        { vehicleId },
      );
    }
  }

  private buildQueueRegistryProjection(): QueueRegistryProjection {
    try {
      const vehicles = this.regulatoryRegistryService.listVehicles();
      const drivers = this.regulatoryRegistryService.listDrivers();
      const supplyPairs = this.regulatoryRegistryService.listSupplyPairs();
      return {
        authorityAvailable: true,
        vehiclesById: new Map(
          vehicles.map((vehicle) => [
            vehicle.vehicleId,
            {
              vehicleId: vehicle.vehicleId,
              plateNo: vehicle.plateNo,
              operatingArea: vehicle.operatingArea,
            },
          ]),
        ),
        driversById: new Map(
          drivers.map((driver) => [
            driver.driverId,
            {
              driverId: driver.driverId,
              name: driver.name,
            },
          ]),
        ),
        pairsByVehicleId: new Map(
          supplyPairs.map((pair) => [
            pair.vehicleId,
            {
              vehicleId: pair.vehicleId,
              driverId: pair.driverId,
            },
          ]),
        ),
      };
    } catch {
      return {
        authorityAvailable: false,
        vehiclesById: new Map(),
        driversById: new Map(),
        pairsByVehicleId: new Map(),
      };
    }
  }

  private buildQueueEntryReadRecord(
    entry: QueueEntryRecord,
    registryProjection: QueueRegistryProjection,
  ): DispatchQueueEntryReadRecord {
    const runtimeProfileCode = entry.runtimeProfileCode ?? null;
    const queueMode = entry.queueMode ?? null;
    const vehicle =
      registryProjection.vehiclesById.get(entry.vehicleId) ?? null;
    const supplyPair =
      registryProjection.pairsByVehicleId.get(entry.vehicleId) ?? null;
    const driver = supplyPair
      ? (registryProjection.driversById.get(supplyPair.driverId) ?? null)
      : null;

    return {
      ...entry,
      runtimeProfileCode,
      queueMode,
      driverId: driver?.driverId ?? null,
      driverName: driver?.name ?? null,
      vehiclePlateNo: vehicle?.plateNo ?? null,
      serviceAreaCode: vehicle?.operatingArea ?? null,
      lastUpdatedAt: entry.checkedOutAt ?? entry.checkedInAt,
      eligibility: this.evaluateQueueEntryEligibility(
        entry,
        registryProjection.authorityAvailable,
        Boolean(vehicle),
      ),
      availableActions: [
        {
          action: "back_to_queue_overview",
          enabled: true,
          riskLevel: "low",
        },
        ...(vehicle
          ? [
              {
                action: "open_vehicle",
                enabled: true,
                riskLevel: "low" as const,
              },
            ]
          : []),
        ...(driver
          ? [
              {
                action: "open_driver",
                enabled: true,
                riskLevel: "low" as const,
              },
            ]
          : []),
        ...(entry.operatingAuthorizationId
          ? [
              {
                action: "open_authorization",
                enabled: true,
                riskLevel: "low" as const,
              },
            ]
          : []),
      ],
    };
  }

  private evaluateQueueEntryEligibility(
    entry: QueueEntryRecord,
    authorityAvailable: boolean,
    vehicleExists: boolean,
  ): DispatchQueueEntryReadRecord["eligibility"] {
    const evaluatedAt = new Date().toISOString();
    if (!entry.runtimeProfileCode || !entry.queueMode) {
      return {
        decision: "denied",
        reasonCode: "QUEUE_CONTEXT_INCOMPLETE",
        evaluatedAt,
      };
    }
    if (!authorityAvailable) {
      return {
        decision: "denied",
        reasonCode: "QUEUE_ELIGIBILITY_AUTHORITY_UNAVAILABLE",
        evaluatedAt,
      };
    }
    if (!vehicleExists) {
      return {
        decision: "denied",
        reasonCode: "VEHICLE_NOT_FOUND",
        evaluatedAt,
      };
    }

    try {
      this.assertQueueEligibility(entry.vehicleId, {
        runtimeProfileCode: entry.runtimeProfileCode,
        queueMode: entry.queueMode,
        operatingAuthorizationId: entry.operatingAuthorizationId ?? null,
      });
      return {
        decision: "eligible",
        reasonCode: null,
        evaluatedAt,
      };
    } catch (error) {
      return {
        decision: "denied",
        reasonCode: this.resolveQueueEligibilityReasonCode(error),
        evaluatedAt,
      };
    }
  }

  private resolveQueueEligibilityReasonCode(
    error: unknown,
  ): DispatchQueueEligibilityReasonCode {
    if (error instanceof ApiRequestError) {
      const response = error.getResponse();
      if (
        response &&
        typeof response === "object" &&
        "error" in response &&
        response.error &&
        typeof response.error === "object" &&
        "code" in response.error &&
        typeof response.error.code === "string"
      ) {
        const reasonCode = response.error.code;
        if (
          reasonCode === "MULTI_TAXI_AUTHORIZATION_REQUIRED" ||
          reasonCode === "MULTI_TAXI_QUEUE_MODE_FORBIDDEN" ||
          reasonCode === "QUEUE_MODE_NOT_ALLOWED" ||
          reasonCode === "VEHICLE_NOT_DISPATCHABLE"
        ) {
          return reasonCode;
        }
      }
    }
    return "QUEUE_ELIGIBILITY_AUTHORITY_UNAVAILABLE";
  }

  private requireActiveBookingServiceProduct(
    businessDispatchSubtype: NonNullable<
      OwnedOrderRecord["businessDispatchSubtype"]
    >,
  ) {
    const serviceProduct =
      this.serviceProductService?.getRuntimeServiceProductByType(
        businessDispatchSubtype,
      ) ?? null;

    if (serviceProduct) {
      if (!serviceProduct.active) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "SERVICE_PRODUCT_INACTIVE",
          "The requested service product is not active.",
          {
            serviceProduct: businessDispatchSubtype,
          },
        );
      }

      if (serviceProduct.timing !== "reservation") {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "INVALID_SERVICE_PRODUCT_TIMING",
          "Tenant bookings require a reservation service product.",
          {
            serviceProduct: businessDispatchSubtype,
            timing: serviceProduct.timing,
          },
        );
      }

      return serviceProduct;
    }

    if (!BOOKING_RULES[businessDispatchSubtype]) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "SERVICE_PRODUCT_INACTIVE",
        "The requested service product is not active.",
        {
          serviceProduct: businessDispatchSubtype,
        },
      );
    }

    return {
      defaultProofRequirements:
        businessDispatchSubtype === "credit_card_airport_transfer"
          ? ["photo", "signoff"]
          : ["photo"],
    };
  }

  private computeBookingWindows(
    businessDispatchSubtype: NonNullable<
      OwnedOrderRecord["businessDispatchSubtype"]
    >,
    reservationWindowStart: string,
  ) {
    const bookingRule = BOOKING_RULES[businessDispatchSubtype];
    const reservationStartMs = new Date(reservationWindowStart).getTime();

    return {
      modifiableUntil: new Date(
        reservationStartMs - bookingRule.modifiableMinutes * 60_000,
      ).toISOString(),
      cancelableUntil: new Date(
        reservationStartMs - bookingRule.cancelableMinutes * 60_000,
      ).toISOString(),
      confirmationWindowMinutes: bookingRule.confirmationWindowMinutes,
    };
  }

  private assertBookingModifiable(order: OwnedOrderRecord) {
    if (order.status === "cancelled" || order.status === "completed") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_MODIFIABLE",
        "The order can no longer be modified.",
        {
          orderId: order.orderId,
          status: order.status,
        },
      );
    }
    if (!order.modifiableUntil) {
      return;
    }
    if (new Date().getTime() <= new Date(order.modifiableUntil).getTime()) {
      return;
    }

    throw new ApiRequestError(
      HttpStatus.CONFLICT,
      "ORDER_NOT_MODIFIABLE",
      "The order can no longer be modified.",
      {
        orderId: order.orderId,
        modifiableUntil: order.modifiableUntil,
      },
    );
  }

  private assertOrderCancelable(order: OwnedOrderRecord) {
    if (order.status === "cancelled" || order.status === "completed") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_CANCELABLE",
        "The order can no longer be cancelled.",
        {
          orderId: order.orderId,
          status: order.status,
        },
      );
    }

    const createdAtMs = new Date(order.createdAt).getTime();
    if (
      order.partnerEntrySlug &&
      order.status === "created" &&
      Number.isFinite(createdAtMs) &&
      Date.now() <= createdAtMs + REFERRAL_PASSENGER_CANCEL_WINDOW_MS
    ) {
      return;
    }

    if (order.dispatchSemantics === "reservation") {
      if (
        order.cancelableUntil &&
        new Date().getTime() > new Date(order.cancelableUntil).getTime()
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "ORDER_NOT_CANCELABLE",
          "The order can no longer be cancelled.",
          {
            orderId: order.orderId,
            cancelableUntil: order.cancelableUntil,
          },
        );
      }
      return;
    }

    if (
      ![
        "created",
        "recording_pending",
        "ready_for_dispatch",
        "assigned",
        "driver_accepted",
        "dispatch_failed",
        "dispatch_timeout",
        "no_supply",
        "delayed_queue",
        "redispatch_required",
      ].includes(order.status)
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_CANCELABLE",
        "The order can no longer be cancelled.",
        {
          orderId: order.orderId,
          status: order.status,
        },
      );
    }
  }

  private resolveConfirmationWindowMinutes(
    order: OwnedOrderRecord,
  ): number | null {
    if (order.businessDispatchSubtype) {
      return (
        BOOKING_RULES[order.businessDispatchSubtype]
          ?.confirmationWindowMinutes ?? null
      );
    }
    if (
      order.runtimeProfileCode === "ordinary_taxi" &&
      order.serviceProductCode === "taxi_reservation"
    ) {
      return ORDINARY_TAXI_RESERVATION_CONFIRMATION_WINDOW_MINUTES;
    }
    return null;
  }

  private isWithinConfirmationWindow(order: OwnedOrderRecord, now: string) {
    if (
      order.dispatchSemantics !== "reservation" ||
      !order.reservationWindowStart
    ) {
      return false;
    }

    const confirmationWindowMinutes =
      this.resolveConfirmationWindowMinutes(order);
    if (confirmationWindowMinutes === null) {
      return false;
    }

    const reservationStartMs = new Date(order.reservationWindowStart).getTime();
    const nowMs = new Date(now).getTime();
    if (!Number.isFinite(reservationStartMs) || !Number.isFinite(nowMs)) {
      return false;
    }
    const thresholdMs = reservationStartMs - confirmationWindowMinutes * 60_000;
    return nowMs >= thresholdMs;
  }

  private transitionReservationHold(
    order: OwnedOrderRecord,
    targetStatus: ReservationHoldStatus,
  ) {
    const currentStatus = order.reservationHoldStatus;
    const allowedTargets = RESERVATION_HOLD_VALID_TRANSITIONS[currentStatus];
    if (!allowedTargets.includes(targetStatus)) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "INVALID_HOLD_TRANSITION",
        `Cannot transition reservation hold from '${currentStatus}' to '${targetStatus}'.`,
        {
          orderId: order.orderId,
          currentStatus,
          targetStatus,
          allowedTargets: [...allowedTargets],
        },
      );
    }
    order.reservationHoldStatus = targetStatus;
  }

  private resolveNoSupplyEscalation(
    order: OwnedOrderRecord,
  ): NoSupplyEscalationAction {
    // First attempt: move to delayed retry queue for automatic retry
    if (order.dispatchAttemptCount < 1) {
      return "move_to_delayed_queue";
    }
    // After first retry failure: escalate to ops for manual intervention
    return "escalate_to_ops";
  }

  async handleDispatchTimeout(
    orderId: string,
    timeoutReasonCode: "acceptance_timeout" | "matching_timeout",
    requestId?: string,
    options?: DispatchTimeoutOptions,
  ) {
    if (this.ownedMobilityRepository?.isEnabled()) {
      await Promise.all([...this.pendingWorkflowWrites]);
    }
    const afterCommit: (() => void)[] = [];
    const result = this.ownedMobilityRepository?.isEnabled()
      ? await this.ownedMobilityRepository.withTransaction((tx) =>
          this.applyDispatchTimeout(
            orderId,
            timeoutReasonCode,
            requestId,
            options,
            afterCommit,
            tx,
          ),
        )
      : await this.applyDispatchTimeout(
          orderId,
          timeoutReasonCode,
          requestId,
          options,
          afterCommit,
        );
    for (const publish of afterCommit) publish();
    return result;
  }

  private async applyDispatchTimeout(
    orderId: string,
    timeoutReasonCode: "acceptance_timeout" | "matching_timeout",
    requestId: string | undefined,
    options: DispatchTimeoutOptions | undefined,
    afterCommit: (() => void)[],
    tx?: OwnedMobilityQueryExecutor,
  ) {
    // Shared assignment -> task -> job -> order locks fence stale workers,
    // including timers whose cache has never observed an assignment.
    const current = tx
      ? await this.ownedMobilityRepository!.loadOrderCancellationForUpdate(
          tx,
          orderId,
          { includeAttemptSequences: true },
        )
      : null;
    const order = current?.order ?? this.requireOrder(orderId);
    const now = new Date().toISOString();

    const activeJob = (current?.dispatchJobs ?? this.dispatchJobs).find(
      (job) =>
        job.orderId === orderId &&
        ["matching", "assigned"].includes(job.status),
    );

    const latestAssignment = current
      ? current.assignment
      : activeJob
        ? this.dispatchAssignments.find(
            (assignment) =>
              assignment.dispatchJobId === activeJob.dispatchJobId &&
              ["assigned", "accepted"].includes(assignment.status),
          )
        : null;

    // A new dispatch may have replaced the job after the sweep read it.
    // Compare the original job and cutoff against the locked current row.
    const timer = options?.matchingTimer;
    if (
      timer &&
      (activeJob?.dispatchJobId !== timer.jobId ||
        activeJob.status !== "matching" ||
        !(Date.parse(activeJob.createdAt) < timer.cutoffMs))
    ) {
      return {
        orderId,
        status: order.status,
        timeoutReasonCode,
        escalationAction: "superseded" as const,
      };
    }

    // SD §7.6: an acceptance timeout is armed for one specific offer and
    // must be able to name it -- without a target, there is nothing to fence
    // the timer to "whatever assignment happens to be latest" (see below),
    // which is exactly the unfenced case this guard exists to reject.
    if (
      timeoutReasonCode === "acceptance_timeout" &&
      !options?.targetAssignmentId
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "ACCEPTANCE_TIMEOUT_TARGET_REQUIRED",
        "An acceptance timeout must name the assignment its timer was armed for.",
        { orderId },
      );
    }

    // SD §7.6: "不能直接沿用 handleDispatchTimeout(orderId) 再尋找最新
    // assignment 取消" -- a timer set for one specific offer must not cancel
    // whatever assignment happens to be latest by the time it fires (a
    // reassign or a fresh dispatch attempt may have already replaced it),
    // nor an offer that already left the "pending acceptance" state since
    // the timer was armed -- an accepted offer is no longer waiting on this
    // timeout, and cancelling it here would undo a driver's acceptance out
    // from under them. Both cases are indistinguishable "this timer no
    // longer applies" outcomes and resolve the same way: leave state and
    // reservations untouched instead of closing a different, or no longer
    // pending, assignment.
    if (
      options?.targetAssignmentId &&
      (latestAssignment?.assignmentId !== options.targetAssignmentId ||
        latestAssignment.status !== "assigned")
    ) {
      return {
        orderId,
        status: order.status,
        timeoutReasonCode,
        escalationAction: "superseded" as const,
      };
    }

    const retry = options?.retryOffer;
    if (
      retry &&
      (!latestAssignment ||
        retry.targetJobId !== activeJob?.dispatchJobId ||
        retry.targetJobId !== latestAssignment.dispatchJobId ||
        (retry.assignmentVersion ?? retry.round) !==
          latestAssignment.assignmentVersion ||
        retry.round !== latestAssignment.assignmentVersion ||
        retry.acceptanceDeadline !== latestAssignment.acceptanceDeadline)
    ) {
      return {
        orderId,
        status: order.status,
        timeoutReasonCode,
        escalationAction: "superseded" as const,
      };
    }

    // SD §7.6: a `matching_timeout` armed while the order had no assignment
    // yet is allowed to omit a target (there is nothing to name). But if an
    // assignment now exists, this timer predates it and is exactly as stale
    // as an untargeted `acceptance_timeout` would be -- without this guard
    // it would fall through to closing whatever offer is latest, including
    // one made after this timer was armed. Treat it as superseded instead of
    // resolving it against an assignment it was never armed for.
    if (
      timeoutReasonCode === "matching_timeout" &&
      !options?.targetAssignmentId &&
      latestAssignment
    ) {
      return {
        orderId,
        status: order.status,
        timeoutReasonCode,
        escalationAction: "superseded" as const,
      };
    }

    // SD §7.6 / Review Round 4: Stale-worker and timer fencing.
    // Pre-trip matching and offer acceptance states are timeoutable:
    // ["created", "ready_for_dispatch", "redispatch_required", "assigned", "preassigned", "delayed_queue"].
    // Note: "preassigned" (unmatched reservation hold) and "delayed_queue" (unassigned order awaiting supply retry)
    // are explicitly validated by canonical test suites (SR-QA-DRIVER-001 C053, SR-QA-DISPATCH-001 C038)
    // to transition to dispatch_timeout and enter the redispatch priority queue upon matching_timeout.
    // All other statuses are non-timeoutable and must be treated as superseded:
    // - Terminal states: "completed", "cancelled"
    // - Active in-trip execution states: "driver_accepted", "enroute_pickup", "arrived_pickup", "on_trip", "proof_pending"
    // - Already timed out: "dispatch_timeout"
    // - Operator manual-intervention / held exception states: "no_supply", "exception_hold", "dispatch_failed", "recording_pending"
    const nonTimeoutableStatuses = [
      "completed",
      "cancelled",
      "driver_accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
      "proof_pending",
      "dispatch_timeout",
      "no_supply",
      "exception_hold",
      "dispatch_failed",
      "recording_pending",
    ];
    const timeoutableStatuses = [
      "created",
      "ready_for_dispatch",
      "redispatch_required",
      "assigned",
      "preassigned",
      "delayed_queue",
    ];
    if (
      nonTimeoutableStatuses.includes(order.status) ||
      !timeoutableStatuses.includes(order.status)
    ) {
      return {
        orderId,
        status: order.status,
        timeoutReasonCode,
        escalationAction: "superseded" as const,
      };
    }

    let closedPrevious: {
      assignment: DispatchAssignmentRecord;
      task: DriverTaskRecord | null;
    } | null = null;
    if (latestAssignment && this.ownedMobilityRepository?.isEnabled()) {
      // SD §7.6: re-verify under a row lock, shared with accept's own write
      // path, immediately before acting -- the in-memory check above can be
      // stale (e.g. this process's cache lagging another pod's accept), and
      // this is the authoritative fence against a timeout racing an accept.
      // A `null` result means the row already left "assigned" (accepted, or
      // already closed by something else) since the in-memory check above;
      // treat it exactly like the superseded case.
      closedPrevious = await this.closeSupersededDispatchAssignment(
        tx!,
        latestAssignment.assignmentId,
        now,
        ["assigned"],
        true,
      );
      if (!closedPrevious) {
        return {
          orderId,
          status: order.status,
          timeoutReasonCode,
          escalationAction: "superseded" as const,
        };
      }
    }

    const latestTask = current
      ? current.task
      : latestAssignment
        ? this.driverTasks.find(
            (task) =>
              task.assignmentId === latestAssignment.assignmentId &&
              !["completed", "cancelled", "rejected"].includes(task.status),
          )
        : null;

    if (latestAssignment && !this.ownedMobilityRepository?.isEnabled()) {
      const deadline = Date.parse(latestAssignment.acceptanceDeadline ?? "");
      if (
        !Number.isFinite(deadline) ||
        Date.now() < deadline ||
        latestTask?.status !== "pending_acceptance"
      ) {
        return {
          orderId,
          status: order.status,
          timeoutReasonCode,
          escalationAction: "superseded" as const,
        };
      }
    }

    if (latestAssignment) {
      latestAssignment.status = "cancelled";
      latestAssignment.updatedAt = now;
    }
    if (latestTask) {
      latestTask.status = "cancelled";
      latestTask.completedAt = now;
    }
    if (activeJob) {
      activeJob.status = retry ? "matching" : "timed_out";
      activeJob.updatedAt = now;
    }

    order.status = retry ? "redispatch_required" : "dispatch_timeout";
    order.dispatchAttemptCount += 1;
    order.lastDispatchFailureReason = timeoutReasonCode;
    order.queueFamily = "redispatch_priority_queue";
    order.queueEntryReason = "dispatch_timeout_retry";
    order.dispatchTimeout = {
      orderId,
      dispatchJobId: activeJob?.dispatchJobId ?? "",
      timeoutAt: now,
      timeoutReasonCode,
      previousAssignmentId: latestAssignment?.assignmentId ?? null,
      escalationAction: "retry_dispatch",
    };
    order.updatedAt = now;

    const dispatchAttempt: DispatchAttemptRecord = {
      attemptId: randomUUID(),
      dispatchJobId: activeJob?.dispatchJobId ?? "",
      orderId,
      sequence:
        current && activeJob
          ? (current.lastAttemptSequences?.get(activeJob.dispatchJobId) ?? 0) +
            1
          : this.nextAttemptSequence(activeJob?.dispatchJobId ?? ""),
      outcome: "timed_out",
      reasonCode: timeoutReasonCode,
      createdAt: now,
    };

    const traceLog = this.buildTraceLog(orderId, "dispatch.timeout", {
      dispatchJobId: activeJob?.dispatchJobId ?? null,
      timeoutReasonCode,
      previousAssignmentId: latestAssignment?.assignmentId ?? null,
      attemptCount: order.dispatchAttemptCount,
    });

    const changes = {
      orders: [order],
      ...(activeJob ? { dispatchJobs: [activeJob] } : {}),
      // Already durably persisted atomically by closeSupersededDispatchAssignment
      // above when closedPrevious is set; re-including it here would just be a
      // redundant (harmless, but pointless) re-upsert of identical values.
      ...(latestAssignment && !closedPrevious
        ? { dispatchAssignments: [latestAssignment] }
        : {}),
      ...(latestTask && !closedPrevious ? { driverTasks: [latestTask] } : {}),
      dispatchAttempts: [dispatchAttempt],
      dispatchTraceLogs: [traceLog],
    };
    if (tx)
      await this.ownedMobilityRepository!.persistOrderWorkflow(tx, changes);
    else this.persistChanges(changes, "dispatch_timeout");

    afterCommit.push(() => {
      this.orders = [
        order,
        ...this.orders.filter((item) => item.orderId !== orderId),
      ];
      if (activeJob)
        this.dispatchJobs = [
          activeJob,
          ...this.dispatchJobs.filter(
            (item) => item.dispatchJobId !== activeJob.dispatchJobId,
          ),
        ];
      if (latestAssignment)
        this.dispatchAssignments = [
          latestAssignment,
          ...this.dispatchAssignments.filter(
            (item) => item.assignmentId !== latestAssignment.assignmentId,
          ),
        ];
      if (latestTask)
        this.driverTasks = [
          latestTask,
          ...this.driverTasks.filter(
            (item) => item.taskId !== latestTask.taskId,
          ),
        ];
      this.dispatchAttempts = [dispatchAttempt, ...this.dispatchAttempts];
      this.dispatchTraceLogs = [traceLog, ...this.dispatchTraceLogs];

      this.recordAudit(
        {
          actorId: null,
          actorType: "system",
          tenantId: order.tenantId,
          moduleName: "dispatch",
          actionName: "dispatch_timeout",
          resourceType: "order",
          resourceId: orderId,
          newValuesSummary: {
            timeoutReasonCode,
            status: order.status,
            attemptCount: order.dispatchAttemptCount,
          },
        },
        requestId,
      );

      if (latestTask) {
        this.ownedMobilityTaskEventsService.publishTaskCancelled(
          latestTask,
          order,
          requestId,
        );
      }

      this.opsDispatchEventsService?.publishOrderUpdated(order, requestId);
    });

    return {
      orderId,
      status: order.status,
      timeoutReasonCode,
      escalationAction: "retry_dispatch" as NoSupplyEscalationAction,
    };
  }

  resolveNoSupplyOrder(
    orderId: string,
    resolution: "retry_dispatch" | "cancel_with_notification",
    operatorId?: string,
    requestId?: string,
  ) {
    const order = this.requireOrder(orderId);
    const now = new Date().toISOString();

    if (order.status !== "no_supply" && order.status !== "delayed_queue") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ORDER_NOT_IN_NO_SUPPLY",
        "Order is not in a no-supply or delayed queue state.",
        { orderId, status: order.status },
      );
    }

    if (resolution === "cancel_with_notification") {
      order.status = "cancelled";
      order.cancelledAt = now;
      order.cancelReason = "no_supply_cancelled";
      order.updatedAt = now;
      if (order.noSupplyEscalation) {
        order.noSupplyEscalation.resolvedAt = now;
      }
      order.queueFamily = null;
      order.queueEntryReason = null;

      const traceLog = this.appendTrace(orderId, "order.cancelled", {
        reason: "no_supply_cancelled",
        operatorId: operatorId ?? null,
      });

      this.persistChanges(
        { orders: [order], dispatchTraceLogs: [traceLog] },
        "cancel_no_supply",
      );
      this.recordAudit(
        {
          actorId: operatorId ?? null,
          actorType: operatorId ? "ops_user" : "system",
          tenantId: order.tenantId,
          moduleName: "dispatch",
          actionName: "cancel_no_supply",
          resourceType: "order",
          resourceId: orderId,
          newValuesSummary: { status: order.status },
        },
        requestId,
      );
      this.opsDispatchEventsService?.publishOrderUpdated(order, requestId);
      return { orderId, status: order.status };
    }

    // retry_dispatch
    order.status = "ready_for_dispatch";
    order.updatedAt = now;
    if (order.noSupplyEscalation) {
      order.noSupplyEscalation.resolvedAt = now;
    }
    order.queueFamily = null;
    order.queueEntryReason = null;

    const traceLog = this.appendTrace(orderId, "dispatch.no_supply_resolved", {
      resolution: "retry_dispatch",
      operatorId: operatorId ?? null,
    });
    this.persistChanges(
      { orders: [order], dispatchTraceLogs: [traceLog] },
      "resolve_no_supply",
    );
    this.recordAudit(
      {
        actorId: operatorId ?? null,
        actorType: operatorId ? "ops_user" : "system",
        tenantId: order.tenantId,
        moduleName: "dispatch",
        actionName: "resolve_no_supply",
        resourceType: "order",
        resourceId: orderId,
        newValuesSummary: { status: order.status },
      },
      requestId,
    );
    this.opsDispatchEventsService?.publishOrderUpdated(order, requestId);
    return this.dispatchOrder(orderId, { mode: "auto" }, requestId);
  }

  private evaluateExceptionHoldCriteria(
    order: OwnedOrderRecord,
    hasEligibleSupply: boolean,
    now: string,
    holdStatus: ReservationHoldStatus = order.reservationHoldStatus,
  ): { shouldHold: boolean; reasonCode: ExceptionHoldReasonCode } {
    const isReservation = order.dispatchSemantics === "reservation";
    const inWindow = this.isWithinConfirmationWindow(order, now);

    if (!isReservation) {
      return { shouldHold: false, reasonCode: "no_eligible_supply" };
    }

    if (inWindow && holdStatus === "redispatch_queue" && !hasEligibleSupply) {
      return {
        shouldHold: true,
        reasonCode: "confirmation_window_expired",
      };
    }

    if (inWindow && !hasEligibleSupply) {
      return { shouldHold: true, reasonCode: "no_eligible_supply" };
    }

    return { shouldHold: false, reasonCode: "no_eligible_supply" };
  }

  private assertQueueEntryPolicy(dispatchSemantics: DispatchSemantics) {
    const policy = QUEUE_ENTRY_POLICY_MAP[dispatchSemantics];
    if (!policy.allowsQueueEntry) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "QUEUE_ENTRY_NOT_ALLOWED",
        `Queue entry is not allowed for dispatch semantics '${dispatchSemantics}'.`,
        {
          dispatchSemantics,
        },
      );
    }
  }

  private nextQueuePosition(
    siteId: string,
    runtimeProfileCode: RuntimeProfileCode = "ordinary_taxi",
    queueMode: DispatchQueueMode = "physical_rank",
    entries: readonly QueueEntryRecord[] = this.queueEntries,
  ) {
    const activeEntries = entries.filter(
      (entry) =>
        entry.siteId === siteId &&
        entry.status === "checked_in" &&
        (entry.runtimeProfileCode ?? "ordinary_taxi") === runtimeProfileCode &&
        (entry.queueMode ?? "physical_rank") === queueMode,
    );
    const maxPosition = activeEntries.reduce(
      (currentMax, entry) => Math.max(currentMax, entry.position),
      0,
    );
    return maxPosition + 1;
  }

  private queueTraceOrderId(siteId: string, vehicleId: string) {
    return `queue:${siteId}:${vehicleId}`;
  }

  private rebuildQueueEntriesFromTraceLogs(
    traceLogs: readonly DispatchTraceLogRecord[],
  ) {
    const queueEntries = new Map<string, QueueEntryRecord>();
    const sortedTraceLogs = [...traceLogs].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        Number(left.eventType === "queue.entry.closed") -
          Number(right.eventType === "queue.entry.closed") ||
        left.traceId.localeCompare(right.traceId),
    );

    for (const traceLog of sortedTraceLogs) {
      const queueEntryId =
        typeof traceLog.details?.queueEntryId === "string"
          ? traceLog.details.queueEntryId
          : null;
      const vehicleId =
        typeof traceLog.details?.vehicleId === "string"
          ? traceLog.details.vehicleId
          : null;
      const siteId =
        typeof traceLog.details?.siteId === "string"
          ? traceLog.details.siteId
          : null;
      if (!queueEntryId || !vehicleId || !siteId) {
        continue;
      }

      if (traceLog.eventType === "queue.entry.created") {
        queueEntries.set(queueEntryId, {
          queueEntryId,
          vehicleId,
          siteId,
          runtimeProfileCode:
            traceLog.details?.runtimeProfileCode === "multi_taxi_direct" ||
            traceLog.details?.runtimeProfileCode === "business_dispatch"
              ? traceLog.details.runtimeProfileCode
              : "ordinary_taxi",
          queueMode:
            traceLog.details?.queueMode === "virtual_matching" ||
            traceLog.details?.queueMode === "taxi_stand"
              ? traceLog.details.queueMode
              : "physical_rank",
          operatingAuthorizationId:
            typeof traceLog.details?.operatingAuthorizationId === "string"
              ? traceLog.details.operatingAuthorizationId
              : null,
          status: "checked_in",
          position:
            typeof traceLog.details?.position === "number"
              ? traceLog.details.position
              : 0,
          checkedInAt: traceLog.createdAt,
          checkedOutAt: null,
        });
        continue;
      }

      if (traceLog.eventType === "queue.entry.closed") {
        const existingEntry = queueEntries.get(queueEntryId);
        if (!existingEntry) {
          continue;
        }
        existingEntry.status = "checked_out";
        existingEntry.checkedOutAt = traceLog.createdAt;
      }
    }

    return [...queueEntries.values()].sort((left, right) =>
      right.checkedInAt.localeCompare(left.checkedInAt),
    );
  }

  private appendTrace(
    orderId: string,
    eventType: string,
    details?: Record<string, unknown>,
  ) {
    const traceLog: DispatchTraceLogRecord = {
      traceId: randomUUID(),
      orderId,
      eventType,
      message: eventType,
      createdAt: new Date().toISOString(),
    };
    if (details) {
      traceLog.details = details;
    }
    this.dispatchTraceLogs = [traceLog, ...this.dispatchTraceLogs];
    return traceLog;
  }

  private buildTraceLog(
    orderId: string,
    eventType: string,
    details?: Record<string, unknown>,
  ): DispatchTraceLogRecord {
    const traceLog: DispatchTraceLogRecord = {
      traceId: randomUUID(),
      orderId,
      eventType,
      message: eventType,
      createdAt: new Date().toISOString(),
    };
    if (details) {
      traceLog.details = details;
    }
    return traceLog;
  }

  private assertQualifiedVoiceDispatch(
    order: OwnedOrderRecord,
    dispatchJobId: string,
    vehicleId: string,
    driverId: string,
  ) {
    if (order.bookingQualification) {
      const qualification = order.bookingQualification;
      const isRealtime =
        order.dispatchSemantics === "realtime" &&
        qualification.timingMode === "on_demand" &&
        (order.timingMode === undefined || order.timingMode === "on_demand") &&
        qualification.serviceProductCode === "taxi_realtime" &&
        !order.reservationWindowStart &&
        !order.reservationWindowEnd;
      const reservationPickupAt =
        order.reservationWindowStart ?? qualification.requestedAt;
      const isReservation =
        order.dispatchSemantics === "reservation" &&
        qualification.timingMode === "scheduled" &&
        (order.timingMode === undefined || order.timingMode === "scheduled") &&
        qualification.serviceProductCode === "taxi_reservation" &&
        Number.isFinite(Date.parse(qualification.requestedAt)) &&
        Number.isFinite(Date.parse(reservationPickupAt)) &&
        (!order.reservationWindowStart ||
          Date.parse(order.reservationWindowStart) ===
            Date.parse(qualification.requestedAt));
      if (
        qualification.runtimeProfileCode !== "ordinary_taxi" ||
        order.runtimeProfileCode !== qualification.runtimeProfileCode ||
        order.serviceProductCode !== qualification.serviceProductCode ||
        (!isRealtime && !isReservation) ||
        order.operatingAuthorizationId ||
        ["pickup", "dropoff"].some((stop) => {
          const key = stop as "pickup" | "dropoff";
          return (
            order[key].lat !== qualification[key].address.lat ||
            order[key].lng !== qualification[key].address.lng ||
            order[key].placeId !== qualification[key].address.placeId
          );
        })
      )
        throw new ApiRequestError(
          409,
          "VOICE_QUALIFICATION_STALE",
          "Order locations or product no longer match the qualified draft.",
        );
      if (
        !order.bookingRequirements ||
        !this.serviceAreaService ||
        !this.runtimeEligibilityEvaluator ||
        !this.serviceProductService
      )
        throw new ApiRequestError(
          409,
          "VOICE_DISPATCH_POLICY_UNAVAILABLE",
          "Voice dispatch requires complete qualification services.",
        );
      const serviceProductCode = qualification.serviceProductCode;
      const expectedTiming = isReservation ? "reservation" : "realtime";
      this.serviceProductService.assertRuntimeProfileServiceProductActive(
        qualification.runtimeProfileCode,
        serviceProductCode,
      );
      const product =
        this.serviceProductService.getRuntimeServiceProductByType(
          serviceProductCode,
        );
      if (!product?.active || product.timing !== expectedTiming)
        throw new ApiRequestError(
          409,
          "VOICE_PRODUCT_HANDOFF_REQUIRED",
          isReservation
            ? "The reservation product is not active."
            : "The immediate product is not active.",
        );
      assertAutonomousServiceArea(
        this.serviceAreaService.evaluate({
          serviceProductType: serviceProductCode,
          pickup: qualification.pickup.address,
          dropoff: qualification.dropoff.address,
          requestedAt: isReservation
            ? reservationPickupAt
            : new Date().toISOString(),
        }),
      );
      // This synchronous preliminary filter evaluates location/capability.
      // Training and leave are read asynchronously from their authorities in
      // both published candidate filtering and the final assignment recheck.
      if (
        this.runtimeEligibilityEvaluator.assessAutonomous(
          {
            orderId: order.orderId,
            dispatchJobId,
            driverId,
            vehicleId,
            serviceProductCode,
            bookingRequirements: order.bookingRequirements,
          },
          true,
        ) !== "eligible"
      )
        throw new ApiRequestError(
          409,
          "BOOKING_REQUIREMENTS_NOT_MET",
          "All runtime conditions must be satisfied before autonomous assignment.",
        );
    }
  }

  private qualifiedVoiceCandidateAllowed(
    order: OwnedOrderRecord,
    vehicleId: string,
    driverId: string,
  ): boolean {
    try {
      this.assertQualifiedVoiceDispatch(
        order,
        `precheck:${order.orderId}`,
        vehicleId,
        driverId,
      );
      return true;
    } catch (error) {
      if (error instanceof ApiRequestError) return false;
      throw error;
    }
  }

  private prepareDispatchEligibility(
    order: OwnedOrderRecord,
    vehicleIds?: string[],
    executor?: OwnedMobilityQueryExecutor,
  ): MaybePromise<ReadonlyMap<string, VehicleForm | null> | undefined> {
    const matchingSuppressions =
      typeof this.regulatoryRegistryService
        .prepareDispatchMatchingSuppressions === "function"
        ? this.regulatoryRegistryService.prepareDispatchMatchingSuppressions()
        : this.regulatoryRegistryService.prepareMatchingSuppressions();
    const operatorBinding = order.operatingAuthorizationId
      ? this.regulatoryRegistryService.prepareOperatingAuthorizationOperator?.(
          order.operatingAuthorizationId,
        )
      : undefined;
    const vehicleForms = order.serviceSelection?.accessible
      ? this.regulatoryRegistryService.prepareVehicleForms?.(
          vehicleIds ??
            this.regulatoryRegistryService
              .listVehicles()
              .filter((v) =>
                v.supportedServiceBuckets.includes(order.serviceBucket),
              )
              .map((v) => v.vehicleId),
          executor,
        )
      : undefined;
    const capabilities =
      this.vehicleEligibilityService?.prepareVehicleCapabilities?.(
        vehicleIds ?? order.serviceBucket,
      );
    const product =
      order.runtimeProfileCode && order.serviceProductCode
        ? this.serviceProductService?.prepareRuntimeProfileServiceProduct?.(
            order.runtimeProfileCode,
            order.serviceProductCode,
          )
        : undefined;
    if (
      capabilities ||
      product ||
      matchingSuppressions ||
      operatorBinding ||
      vehicleForms
    )
      return Promise.all([
        capabilities,
        vehicleForms,
        product,
        matchingSuppressions,
        operatorBinding,
      ]).then(([, preparedVehicleForms]) => preparedVehicleForms);
  }

  private assertAssignmentEligibilityRecheck(
    order: OwnedOrderRecord,
    dispatchJobId: string,
    vehicleId: string,
    driverId: string,
    preparedVehicleForms?: ReadonlyMap<string, VehicleForm | null>,
  ): MaybePromise<void> {
    try {
      this.assertBookingRequirementCandidate(
        order,
        vehicleId,
        preparedVehicleForms,
      );
      this.assertQualifiedVoiceDispatch(
        order,
        dispatchJobId,
        vehicleId,
        driverId,
      );

      if (
        order.operatingAuthorizationId &&
        typeof this.regulatoryRegistryService
          .evaluateVehicleOperatorExclusivity === "function"
      ) {
        const exclusivityDecision =
          this.regulatoryRegistryService.evaluateVehicleOperatorExclusivity(
            vehicleId,
            {
              operatingAuthorizationId: order.operatingAuthorizationId,
              auditRefusal: true,
            },
          );
        if (!exclusivityDecision.allowed) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            exclusivityDecision.reasonCode === "exclusivity_other_operator"
              ? "VEHICLE_EXCLUSIVITY_OTHER_OPERATOR"
              : "VEHICLE_EXCLUSIVITY_OPERATOR_UNBOUND",
            exclusivityDecision.reasonCode === "exclusivity_other_operator"
              ? "Vehicle is exclusively bound to another operator for the active period."
              : "Vehicle exclusivity declaration is not yet bound to an operator ID.",
            {
              dispatchJobId,
              orderId: order.orderId,
              vehicleId,
              driverId,
              operatingAuthorizationId: order.operatingAuthorizationId,
              reasonCode: exclusivityDecision.reasonCode,
              reasonCodes: exclusivityDecision.reasonCode
                ? [exclusivityDecision.reasonCode]
                : [],
              requestingOperatorId: exclusivityDecision.requestingOperatorId,
              boundOperatorId: exclusivityDecision.boundOperatorId,
              evaluatedAt: exclusivityDecision.evaluatedAt,
            },
          );
        }
      }

      const suppressionTarget =
        this.resolveOrderMatchingSuppressionTarget(order);
      if (this.vehicleEligibilityService) {
        this.vehicleEligibilityService.assertDispatchAssignmentEligible(
          order,
          vehicleId,
          driverId,
          {
            platformCode: suppressionTarget.platformCode,
            serviceBucket: suppressionTarget.serviceBucket,
            failClosedOnUnknownScope: true,
          },
        );
      } else {
        if (
          !(order.operatingAuthorizationId
            ? this.regulatoryRegistryService.getVehicleDispatchability(
                vehicleId,
                order.serviceBucket,
                {
                  operatingAuthorizationId: order.operatingAuthorizationId,
                  auditRefusal: true,
                },
              )
            : this.regulatoryRegistryService.getVehicleDispatchability(
                vehicleId,
                order.serviceBucket,
              ))
        ) {
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "VEHICLE_NOT_DISPATCHABLE",
            "Vehicle is not eligible for dispatch.",
            { vehicleId },
          );
        }

        if (
          !this.regulatoryRegistryService.getDriverAvailability(
            driverId,
            order.serviceBucket,
            {
              platformCode: suppressionTarget.platformCode,
              failClosedOnUnknownScope: true,
            },
          )
        ) {
          throw new ApiRequestError(
            HttpStatus.BAD_REQUEST,
            "DRIVER_NOT_AVAILABLE",
            "Driver is not eligible for dispatch.",
            { driverId },
          );
        }
      }
    } catch (error) {
      if (!(error instanceof ApiRequestError)) {
        throw error;
      }

      const response = error.getResponse() as {
        error?: {
          code?: string;
          details?: Record<string, unknown>;
        };
      };
      const reasonCode = this.normalizeAssignmentEligibilityReasonCode(
        response.error?.code,
      );
      if (!reasonCode) {
        throw error;
      }

      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
        "Eligibility changed before assignment. Refresh candidates and retry.",
        {
          dispatchJobId,
          orderId: order.orderId,
          vehicleId,
          driverId,
          serviceProductCode: this.resolveServiceProductCodeForOrder(order),
          reasonCodes: [reasonCode],
          latestEligibility: response.error?.details ?? null,
        },
      );
    }

    // Vehicle/driver eligibility passed. Also re-check the driver's
    // cross-platform presence right before committing the assignment: it can
    // change between candidate listing and assignment just like the checks
    // above, and reuses the same "refresh and retry" contract.
    if (!this.platformPresenceService && !this.runtimeEligibilityEvaluator) {
      return;
    }
    return this.assertCurrentDriverAvailability(
      order,
      dispatchJobId,
      vehicleId,
      driverId,
    );
  }

  private async assertCurrentDriverAvailability(
    order: OwnedOrderRecord,
    dispatchJobId: string,
    vehicleId: string,
    driverId: string,
  ): Promise<void> {
    const driverReasons = await this.currentDriverRequirementBlocks(
      driverId,
      vehicleId,
    );
    if (driverReasons.length) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
        "Driver leave or training eligibility changed. Refresh candidates and retry.",
        {
          dispatchJobId,
          orderId: order.orderId,
          vehicleId,
          driverId,
          reasonCodes: driverReasons,
        },
      );
    }
    const block =
      await this.platformPresenceService?.findDispatchBlockingPresence(
        driverId,
      );
    if (!block) {
      return;
    }

    throw new ApiRequestError(
      HttpStatus.CONFLICT,
      "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
      "Eligibility changed before assignment. Refresh candidates and retry.",
      {
        dispatchJobId,
        orderId: order.orderId,
        vehicleId,
        driverId,
        serviceProductCode: this.resolveServiceProductCodeForOrder(order),
        reasonCodes: [
          block.reason === "busy"
            ? "DRIVER_BUSY_ON_OTHER_PLATFORM"
            : "DRIVER_DISCONNECTED_ON_OTHER_PLATFORM",
        ],
        latestEligibility: { platformPresence: block },
      },
    );
  }

  private normalizeAssignmentEligibilityReasonCode(code?: string) {
    switch (code) {
      case "SERVICE_PRODUCT_INACTIVE":
        return "SERVICE_PRODUCT_INACTIVE";
      case "VEHICLE_NOT_DISPATCHABLE":
      case "VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT":
      case "TAXI_METER_REQUIRED":
      case "AIRPORT_PERMIT_REQUIRED":
      case "FIXED_FARE_NOT_ALLOWED":
        return "VEHICLE_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT";
      case "DRIVER_NOT_AVAILABLE":
      case "DRIVER_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT":
        return "DRIVER_NOT_ELIGIBLE_FOR_SERVICE_PRODUCT";
      default:
        return null;
    }
  }

  private resolveServiceProductCodeForOrder(
    order: Pick<
      OwnedOrderRecord,
      "serviceBucket" | "businessDispatchSubtype" | "serviceProductCode"
    >,
  ): ServiceProductType | null {
    // Booking-origin value wins; derivation is only a legacy fallback.
    if (order.serviceProductCode) {
      return order.serviceProductCode;
    }

    if (this.vehicleEligibilityService) {
      return this.vehicleEligibilityService.resolveServiceProductForOwnedOrder(
        order,
      );
    }

    return order.serviceBucket === "standard_taxi"
      ? "taxi_realtime"
      : (order.businessDispatchSubtype ?? null);
  }

  private assertSandboxDispatchGate(
    order: OwnedOrderRecord,
    dispatchJobId: string,
    vehicleId: string,
    driverId: string,
    sandboxDispatchSnapshot?: AssignDispatchCommand["sandboxDispatchSnapshot"],
    requestId?: string,
  ) {
    if (
      !this.sandboxDispatchGateService?.shouldEvaluateSandboxAssignment(
        vehicleId,
      )
    ) {
      return;
    }

    return this.afterMaybePromise(
      this.refreshPassengerDisclosureSnapshot(order),
      (hydratedOrder) =>
        this.afterMaybePromise(
          this.sandboxDispatchGateService!.buildAssignmentGateInput({
            orderId: hydratedOrder.orderId,
            dispatchJobId,
            vehicleId,
            driverId,
            bookingWindow: {
              start: hydratedOrder.reservationWindowStart,
              end: hydratedOrder.reservationWindowEnd,
            },
            pickup: hydratedOrder.pickup,
            dropoff: hydratedOrder.dropoff,
            entitlement: sandboxDispatchSnapshot?.entitlement ?? null,
            candidateRoute: sandboxDispatchSnapshot?.candidateRoute ?? null,
            providerCapabilities:
              sandboxDispatchSnapshot?.providerCapabilities ?? null,
            telemetry: sandboxDispatchSnapshot?.telemetry ?? null,
            regulatory: sandboxDispatchSnapshot?.regulatory ?? null,
            recorder: sandboxDispatchSnapshot?.recorder ?? null,
            holdState: sandboxDispatchSnapshot?.holdState ?? null,
            limits: sandboxDispatchSnapshot?.limits ?? null,
            passengerDisclosure: hydratedOrder.passengerDisclosure
              ? {
                  channel: hydratedOrder.passengerDisclosure.channel,
                  policyId: hydratedOrder.passengerDisclosure.policyId,
                  policyVersion:
                    hydratedOrder.passengerDisclosure.policyVersion,
                  messageCode: hydratedOrder.passengerDisclosure.messageCode,
                  requiresAcknowledgement:
                    hydratedOrder.passengerDisclosure.requiresAcknowledgement,
                  acknowledgementMode:
                    hydratedOrder.passengerDisclosure.acknowledgementMode,
                  acknowledgedAt:
                    hydratedOrder.passengerDisclosure.acknowledgedAt,
                  acknowledgementRecordId:
                    hydratedOrder.passengerDisclosure.acknowledgementRecordId,
                }
              : null,
          }),
          (gateInput) =>
            this.sandboxDispatchGateService!.assertAssignmentEligible(
              gateInput,
              requestId,
            ),
        ),
    );
  }

  // Stamp the precise service-product code onto a freshly-built order so it
  // originates at booking intake and flows unchanged downstream. Idempotent: an
  // order that already carries the code is returned untouched.
  private stampServiceProductCode<T extends OwnedOrderRecord>(order: T): T {
    if (order.serviceProductCode) {
      return order;
    }
    return {
      ...order,
      ...(order.bookingQualification
        ? { bookingQualification: structuredClone(order.bookingQualification) }
        : {}),
      serviceProductCode: this.resolveServiceProductCodeForOrder(order),
    };
  }

  private buildDispatchAssignmentBundle(
    dispatchJob: DispatchJobRecord,
    order: OwnedOrderRecord,
    vehicleId: string,
    driverId: string,
    _sandboxDispatchSnapshot?: AssignDispatchCommand["sandboxDispatchSnapshot"],
    options?: CreateDispatchAssignmentOptions,
    ratingSummary?: DriverRatingSummary | null,
  ): MaybePromise<DispatchAssignmentBundle> {
    const now = new Date().toISOString();
    const nextOrder = this.cloneOrder(order);
    const nextDispatchJob = { ...dispatchJob };
    const taskId = randomUUID();
    const serviceProductCode = this.resolveServiceProductCodeForOrder(order);
    const acceptanceTimeoutMs = Number(
      process.env.DISPATCH_ACCEPTANCE_TIMEOUT_MS ?? 60_000,
    );
    if (
      !Number.isSafeInteger(acceptanceTimeoutMs) ||
      acceptanceTimeoutMs <= 0
    ) {
      throw new Error(
        "DISPATCH_ACCEPTANCE_TIMEOUT_MS must be a positive integer",
      );
    }
    const assignment: DispatchAssignmentRecord = {
      ...(order.serviceSelection
        ? { serviceSelection: { ...order.serviceSelection } }
        : {}),
      ...(order.bookingQualification
        ? { bookingQualification: structuredClone(order.bookingQualification) }
        : {}),
      ...(order.bookingRequirements
        ? { bookingRequirements: structuredClone(order.bookingRequirements) }
        : {}),
      assignmentId: randomUUID(),
      dispatchJobId: dispatchJob.dispatchJobId,
      orderId: order.orderId,
      taskId,
      serviceProductCode,
      vehicleId,
      driverId,
      assignmentType: order.fixedPrice ? "fixed_price" : "metered",
      ...(options?.dispatchAttemptSequence &&
        !options.previousAssignmentId && {
          assignmentVersion: options.dispatchAttemptSequence,
        }),
      status: "assigned",
      acceptanceDeadline: new Date(
        Date.parse(now) + acceptanceTimeoutMs,
      ).toISOString(),
      acceptedAt: null,
      rejectedAt: null,
      rejectReasonCode: null,
      createdAt: now,
      updatedAt: now,
    };
    const selectedStops =
      order.businessDispatchSubtype === "travel_agency_transfer" &&
      order.partnerBookingDetails?.subtype === "travel_agency_transfer"
        ? (order.partnerBookingDetails.routeStops ?? [])
        : [];
    const routePlaces =
      !this.forwarderSourceMap.has(order.orderId) && selectedStops.length
        ? [order.pickup, ...selectedStops, order.dropoff]
        : [];
    const task: DriverTaskRecord = {
      ...(order.serviceSelection
        ? { serviceSelection: { ...order.serviceSelection } }
        : {}),
      ...(order.bookingQualification
        ? { bookingQualification: structuredClone(order.bookingQualification) }
        : {}),
      ...(order.bookingRequirements
        ? { bookingRequirements: structuredClone(order.bookingRequirements) }
        : {}),
      taskId,
      orderId: order.orderId,
      dispatchJobId: dispatchJob.dispatchJobId,
      assignmentId: assignment.assignmentId,
      serviceProductCode,
      driverId,
      vehicleId,
      sourcePlatform: this.forwarderSourceMap.get(order.orderId) ?? null,
      routeProvided:
        routePlaces.length > 0 &&
        routePlaces.every(
          (place) =>
            typeof place.lat === "number" &&
            Number.isFinite(place.lat) &&
            Math.abs(place.lat) <= 90 &&
            typeof place.lng === "number" &&
            Number.isFinite(place.lng) &&
            Math.abs(place.lng) <= 180,
        ),
      waypoints: routePlaces.map((place, sequence) => ({
        sequence,
        label:
          sequence === 0
            ? "上車點"
            : sequence === routePlaces.length - 1
              ? "下車點"
              : `停靠點 ${sequence}`,
        address: place.address,
        lat: place.lat ?? null,
        lng: place.lng ?? null,
        arrivedAt: null,
        departedAt: null,
      })),
      status: "pending_acceptance",
      acceptedAt: null,
      departedAt: null,
      arrivedPickupAt: null,
      startedAt: null,
      completedAt: null,
      actualDistanceKm: null,
      actualDurationSec: null,
      fare: null,
      proof: null,
    };
    // Preserve the unedited legacy waypoint shape on initial assignment so
    // existing readers/E2E assertions see unchanged waypoints until an
    // ordinary booking route edit actually changes this task's route, and
    // clear any superseded task's route history from `nextOrder` on reassign.
    delete nextOrder.routeRevision;
    delete nextOrder.routeHistory;
    const dispatchAttempt: DispatchAttemptRecord = {
      attemptId: randomUUID(),
      dispatchJobId: dispatchJob.dispatchJobId,
      orderId: order.orderId,
      sequence:
        options?.dispatchAttemptSequence ??
        this.nextAttemptSequence(dispatchJob.dispatchJobId),
      outcome: "assigned",
      reasonCode: null,
      createdAt: now,
    };

    nextDispatchJob.status = "assigned";
    nextDispatchJob.updatedAt = now;
    nextOrder.status = "assigned";
    nextOrder.updatedAt = now;

    const traceLogs: DispatchTraceLogRecord[] = [];
    if (
      nextOrder.dispatchSemantics === "reservation" &&
      nextOrder.reservationHoldStatus !== "released"
    ) {
      this.transitionReservationHold(nextOrder, "released");
      nextOrder.reservationHoldExpiresAt = now;
      traceLogs.push(
        this.buildTraceLog(nextOrder.orderId, "reservation.hold.released", {
          dispatchJobId: dispatchJob.dispatchJobId,
          reservationHoldId: nextOrder.reservationHoldId,
          reason: "assignment_confirmed",
        }),
      );
    }

    traceLogs.push(
      this.buildTraceLog(nextOrder.orderId, "dispatch.assigned", {
        dispatchJobId: dispatchJob.dispatchJobId,
        assignmentId: assignment.assignmentId,
        taskId,
        vehicleId,
        driverId,
      }),
    );

    return this.afterMaybePromise(
      this.buildPassengerAssignmentAuthority(
        nextOrder,
        nextDispatchJob,
        assignment,
        vehicleId,
        driverId,
        now,
        ratingSummary ?? this.createNewDriverRatingSummary(driverId, now),
      ),
      (passengerAuthority) => ({
        order: nextOrder,
        dispatchJob: nextDispatchJob,
        assignment,
        task,
        dispatchAttempt,
        traceLogs,
        passengerDisclosureSnapshot:
          passengerAuthority.passengerDisclosureSnapshot,
        consumerNotificationOutbox:
          passengerAuthority.consumerNotificationOutbox,
      }),
    );
  }

  private buildPassengerAssignmentAuthority(
    order: OwnedOrderRecord,
    dispatchJob: DispatchJobRecord,
    assignment: DispatchAssignmentRecord,
    vehicleId: string,
    driverId: string,
    now: string,
    ratingSummary: DriverRatingSummary,
  ):
    | {
        passengerDisclosureSnapshot: PassengerDispatchDisclosureSnapshot | null;
        consumerNotificationOutbox: ConsumerNotificationOutboxRecord | null;
      }
    | Promise<{
        passengerDisclosureSnapshot: PassengerDispatchDisclosureSnapshot | null;
        consumerNotificationOutbox: ConsumerNotificationOutboxRecord | null;
      }> {
    if (order.runtimeProfileCode !== "multi_taxi_direct") {
      return {
        passengerDisclosureSnapshot: null,
        consumerNotificationOutbox: null,
      };
    }
    if (
      ratingSummary.displayState === "unavailable" ||
      (ratingSummary.displayState === "rated" &&
        (ratingSummary.averageRating === null ||
          ratingSummary.ratingCount < 1)) ||
      (ratingSummary.displayState === "new_driver" &&
        (ratingSummary.averageRating !== null ||
          ratingSummary.ratingCount !== 0))
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "P5_RATING_STATE_UNINITIALIZED",
        "A canonical driver rating state is required before assignment.",
        {
          driverId,
          displayState: ratingSummary.displayState,
          ratingCount: ratingSummary.ratingCount,
        },
      );
    }

    const disclosure =
      this.regulatoryRegistryService.getVehiclePassengerDisclosureProfile(
        vehicleId,
      );
    if (!disclosure || disclosure.status !== "complete") {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "P5_VEHICLE_DISCLOSURE_INCOMPLETE",
        "A complete vehicle passenger disclosure profile is required before assignment.",
        { vehicleId, missingFieldCodes: disclosure?.missingFieldCodes ?? [] },
      );
    }

    const credential =
      this.regulatoryRegistryService.getDriverPublicRegistrationCredential(
        driverId,
      );
    const credentialExpiryMs = driverCredentialExpiryMs(
      credential?.effectiveUntil,
    );
    if (
      !credential ||
      credential.status !== "verified_active" ||
      !credential.effectiveUntil ||
      !Number.isFinite(credentialExpiryMs) ||
      credentialExpiryMs <= Date.parse(now)
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "P5_DRIVER_REGISTRATION_NOT_ACTIVE",
        "A verified and effective public driver registration is required before assignment.",
        { driverId, status: credential?.status ?? "missing" },
      );
    }

    const vehicle = this.regulatoryRegistryService
      .listVehicles()
      .find((record) => record.vehicleId === vehicleId);
    const driver = this.regulatoryRegistryService
      .listDrivers()
      .find((record) => record.driverId === driverId);
    if (!vehicle) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "P5_VEHICLE_REGISTRY_MISSING",
        "The assigned vehicle is missing from the canonical registry.",
        { vehicleId },
      );
    }
    const assignmentVersion =
      this.passengerDisclosureSnapshots.filter(
        (snapshot) => snapshot.orderId === order.orderId,
      ).length + 1;
    const routeSnapshotId = randomUUID();
    const quoteSnapshotId = randomUUID();
    const registrationEffectiveUntil = credential.effectiveUntil;
    const ratingDisplayState = ratingSummary.displayState;
    return this.afterMaybePromise(
      this.ownedMobilityRepository?.isEnabled()
        ? this.ownedMobilityRepository.findBookedPassengerQuote(order)
        : null,
      (bookingQuote) => {
        const routeFare = this.buildFareQuoteSnapshot(
          order,
          routeSnapshotId,
          quoteSnapshotId,
          now,
          bookingQuote,
        );
        if (!this.isResolvedRouteFareSnapshot(routeFare)) {
          return this.recordFareQuoteAnomalyAndFail(
            "route_unresolved",
            routeFare,
          );
        }
        const anomalyReason = this.resolveFareQuoteAnomalyReason(order);
        if (anomalyReason) {
          return this.recordFareQuoteAnomalyAndFail(anomalyReason, routeFare);
        }
        const snapshot: PassengerDispatchDisclosureSnapshot = {
          snapshotId: randomUUID(),
          runtimeProfileCode: "multi_taxi_direct",
          orderId: order.orderId,
          bookingId: order.bookingId,
          dispatchJobId: dispatchJob.dispatchJobId,
          assignmentId: assignment.assignmentId,
          assignmentVersion,
          vehicle: {
            vehicleId,
            make: disclosure.make,
            model: disclosure.model,
            plateNo: vehicle.plateNo,
            modelYear: disclosure.modelYear,
            doorCount: disclosure.doorCount,
            color: disclosure.color,
            profileVersion: disclosure.version,
          },
          driver: {
            driverId,
            displayName: driver?.name ?? null,
            registrationMaskedDisplay: credential.maskedDisplay,
            registrationStatus: "verified_active",
            registrationEffectiveUntil,
            credentialVersion: credential.version,
          },
          rating: {
            displayState: ratingDisplayState,
            averageRating: ratingSummary.averageRating,
            ratingCount: ratingSummary.ratingCount,
            aggregateVersion: ratingSummary.aggregateVersion,
          },
          eta: {
            minutes: order.etaSnapshot?.etaMinutes ?? null,
            calculatedAt: order.etaSnapshot?.calculatedAt ?? null,
            locationFreshness: "missing",
          },
          routeFare,
          createdAt: now,
          supersededAt: null,
        };
        // Must match the passenger-authority derivation: a phone-only passenger is
        // peppered and hashed, never stored as a raw number on an outbox row.
        const passengerSubjectRef = resolvePassengerSubjectRef(order.passenger);
        const outbox: ConsumerNotificationOutboxRecord = {
          outboxId: randomUUID(),
          orderId: order.orderId,
          passengerSubjectRef,
          eventType:
            assignmentVersion > 1
              ? "assignment_replaced"
              : "assignment_disclosure_ready",
          assignmentVersion,
          payload: {
            snapshotId: snapshot.snapshotId,
            assignmentId: assignment.assignmentId,
          },
          status: "pending",
          attemptCount: 0,
          nextAttemptAt: now,
          createdAt: now,
          deliveredAt: null,
        };
        const authority = {
          passengerDisclosureSnapshot: snapshot,
          consumerNotificationOutbox: outbox,
        };
        return authority;
      },
    );
  }

  private buildFareQuoteSnapshot(
    order: OwnedOrderRecord,
    routeSnapshotId: string,
    quoteSnapshotId: string,
    generatedAt: string,
    bookingQuote?: PassengerBookingFareDisclosure | null,
  ): FareQuoteAnomalySnapshot {
    const fareMinor = order.quotedFare?.amountMinor ?? null;
    const buildAddress = (
      address: OwnedOrderRecord["pickup"],
    ): FareQuoteAnomalySnapshot["pickup"] => {
      const lat = Number.isFinite(address.lat) ? address.lat! : null;
      const lng = Number.isFinite(address.lng) ? address.lng! : null;
      return {
        ...address,
        lat,
        lng,
        coordinateSource:
          address.coordinateProvenance?.coordinateSource ??
          address.coordinateSource ??
          "legacy_text",
        geocodeConfidence:
          address.coordinateProvenance?.geocodeConfidence ??
          address.geocodeConfidence ??
          "unknown",
        resolvedAt: lat !== null && lng !== null ? generatedAt : null,
      };
    };

    return {
      routeSnapshotId,
      quoteSnapshotId,
      orderId: order.orderId,
      pickup: buildAddress(order.pickup),
      dropoff: buildAddress(order.dropoff),
      estimatedDistanceMeters: null,
      estimatedDurationSeconds: null,
      encodedPolyline: null,
      chargingMode: order.fixedPrice ? "fixed_quote" : "meter_estimate",
      estimatedFareMinor: fareMinor,
      payableFareMinor: fareMinor,
      currency: PLATFORM_CURRENCY,
      farePolicyId: order.operatingAuthorizationId?.trim() ?? "",
      farePolicyVersion: order.quotedFareRuleVersion?.trim() ?? "",
      fareChangeRuleId: "multi_taxi_passenger_confirmation",
      fareChangeRuleVersion: "1",
      fareChangeRuleDisplayText:
        "Fare changes require passenger disclosure and confirmation.",
      passengerConfirmedAt: null,
      generatedAt,
      ...(bookingQuote
        ? {
            routeSnapshotId: bookingQuote.fareSnapshotId,
            quoteSnapshotId: bookingQuote.fareSnapshotId,
            estimatedDistanceMeters: bookingQuote.route.distanceMeters,
            estimatedDurationSeconds: bookingQuote.route.durationSeconds,
            encodedPolyline: bookingQuote.route.encodedPolyline,
            // Booking estimates are whole TWD; disclosure consumers use minor units.
            estimatedFareMinor: bookingQuote.estimatedMin * 100,
            payableFareMinor: null,
            farePolicyVersion: bookingQuote.fareVersion,
            passengerConfirmedAt: bookingQuote.passengerConfirmedAt,
            generatedAt: bookingQuote.createdAt,
            bookingQuote,
          }
        : {}),
    };
  }

  private isResolvedRouteFareSnapshot(
    snapshot: FareQuoteAnomalySnapshot,
  ): snapshot is RouteFareDisclosureSnapshot {
    return (
      Number.isFinite(snapshot.pickup.lat) &&
      Number.isFinite(snapshot.pickup.lng) &&
      snapshot.pickup.resolvedAt !== null &&
      Number.isFinite(snapshot.dropoff.lat) &&
      Number.isFinite(snapshot.dropoff.lng) &&
      snapshot.dropoff.resolvedAt !== null
    );
  }

  private resolveFareQuoteAnomalyReason(
    order: OwnedOrderRecord,
  ): FareQuoteAnomaly | null {
    if (
      !order.operatingAuthorizationId?.trim() ||
      !order.quotedFareRuleVersion?.trim()
    ) {
      return "fare_policy_missing";
    }
    if (
      order.fixedPrice &&
      (!order.quotedFare || !order.quotedFareSource?.trim())
    ) {
      return "quote_provider_unavailable";
    }
    if (
      order.quotedFare &&
      (!Number.isSafeInteger(order.quotedFare.amountMinor) ||
        order.quotedFare.amountMinor <= 0)
    ) {
      return "quote_out_of_range";
    }
    if (
      order.quotedFare &&
      normalisePlatformCurrency(order.quotedFare.currency) !== PLATFORM_CURRENCY
    ) {
      return "calculation_mismatch";
    }
    return null;
  }

  private recordFareQuoteAnomalyAndFail(
    reason: FareQuoteAnomaly,
    snapshot: FareQuoteAnomalySnapshot,
  ): Promise<never> | never {
    const failClosed = (): never => {
      const errors: Record<
        FareQuoteAnomaly,
        { code: string; message: string }
      > = {
        quote_provider_unavailable: {
          code: "P5_QUOTE_PROVIDER_UNAVAILABLE",
          message:
            "A fare quote provider result is required before multi-taxi assignment.",
        },
        quote_out_of_range: {
          code: "P5_QUOTE_OUT_OF_RANGE",
          message:
            "The fare quote is outside the canonical range for assignment.",
        },
        route_unresolved: {
          code: "P5_ROUTE_SNAPSHOT_UNRESOLVED",
          message:
            "Resolved pickup and dropoff coordinates are required before multi-taxi assignment.",
        },
        fare_policy_missing: {
          code: "P5_FARE_POLICY_MISSING",
          message:
            "An active fare policy is required before multi-taxi assignment.",
        },
        calculation_mismatch: {
          code: "P5_FARE_CALCULATION_MISMATCH",
          message:
            "The fare quote does not match the canonical multi-taxi calculation.",
        },
      };
      const error = errors[reason];
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        error.code,
        error.message,
        {
          orderId: snapshot.orderId,
          quoteSnapshotId: snapshot.quoteSnapshotId,
          reason,
        },
      );
    };

    if (!this.fareAnomalyService) {
      return failClosed();
    }
    return this.fareAnomalyService
      .recordQuoteAnomaly({ reason, snapshot })
      .then(failClosed);
  }

  private resolveSuccessfulFareQuoteAnomalies(
    bundle: DispatchAssignmentBundle,
  ): void | Promise<void> {
    if (
      !this.fareAnomalyService ||
      !bundle.passengerDisclosureSnapshot ||
      bundle.order.runtimeProfileCode !== "multi_taxi_direct"
    ) {
      return;
    }
    return this.fareAnomalyService
      .resolveOrderAnomalies(
        bundle.order.orderId,
        bundle.passengerDisclosureSnapshot.createdAt,
      )
      .catch((error: unknown) => {
        // Assignment is already canonical at this point. Do not make callers
        // retry a committed dispatch because stale anomaly cleanup failed.
        this.logger.error(
          `Fare anomaly cleanup failed after assigning order ${bundle.order.orderId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
  }

  private createNewDriverRatingSummary(
    driverId: string,
    calculatedAt: string,
  ): DriverRatingSummary {
    return {
      driverId,
      displayState: "new_driver",
      averageRating: null,
      ratingCount: 0,
      lastRatedAt: null,
      aggregateVersion: 1,
      calculatedAt,
    };
  }

  private clonePassengerDisclosureSnapshot(
    snapshot: PassengerDispatchDisclosureSnapshot,
  ): PassengerDispatchDisclosureSnapshot {
    return structuredClone(snapshot);
  }

  // How many assignments this order has ever had. This is the same quantity the
  // passenger sees as `assignmentVersion` on the disclosure snapshot and the
  // notification outbox: `buildPassengerAssignmentAuthority` derives that from
  // the snapshot count *before* the new assignment is applied, and every
  // multi_taxi_direct assignment produces exactly one snapshot, so the two stay
  // in step. Deriving it here — rather than reading a field off
  // `DispatchAssignmentRecord`, which has none — keeps the guard working for
  // non-multi-taxi orders (no snapshots) and for assignments hydrated from
  // persistence, and needs no schema change. Cancelled assignments stay in the
  // array, so the counter is monotonic per order.
  private currentAssignmentVersion(orderId: string): number {
    return this.dispatchAssignments.filter(
      (assignment) => assignment.orderId === orderId,
    ).length;
  }

  private dispatchTaskOfferPush(
    bundle: DispatchAssignmentBundle,
    requestId?: string,
  ): void {
    try {
      this.driverTaskOfferPushDispatcher?.dispatchTaskOffered(
        bundle.task,
        bundle.assignment,
        requestId,
      );
    } catch (error: unknown) {
      const errorName = error instanceof Error ? error.name : "UnknownError";
      this.logger.warn(
        `Task offer push dispatch failed for ${bundle.task.taskId}: ${errorName}`,
      );
    }
  }

  private applyDispatchAssignmentBundle(
    bundle: DispatchAssignmentBundle,
    requestId?: string,
    persistChanges = true,
  ): MaybePromise<DispatchAssignmentResult> {
    this.orders = [
      bundle.order,
      ...this.orders.filter((order) => order.orderId !== bundle.order.orderId),
    ];
    this.dispatchJobs = [
      bundle.dispatchJob,
      ...this.dispatchJobs.filter(
        (dispatchJob) =>
          dispatchJob.dispatchJobId !== bundle.dispatchJob.dispatchJobId,
      ),
    ];
    this.dispatchAssignments = [bundle.assignment, ...this.dispatchAssignments];
    this.driverTasks = [bundle.task, ...this.driverTasks];
    this.dispatchAttempts = [bundle.dispatchAttempt, ...this.dispatchAttempts];
    for (const traceLog of bundle.traceLogs) {
      this.dispatchTraceLogs = [traceLog, ...this.dispatchTraceLogs];
    }
    if (bundle.passengerDisclosureSnapshot) {
      this.passengerDisclosureSnapshots = [
        bundle.passengerDisclosureSnapshot,
        ...this.passengerDisclosureSnapshots.map((snapshot) =>
          snapshot.orderId === bundle.order.orderId &&
          snapshot.supersededAt === null
            ? {
                ...snapshot,
                supersededAt: bundle.passengerDisclosureSnapshot!.createdAt,
              }
            : snapshot,
        ),
      ];
    }
    if (bundle.consumerNotificationOutbox) {
      this.consumerNotificationOutbox = [
        bundle.consumerNotificationOutbox,
        ...this.consumerNotificationOutbox,
      ];
    }

    const notification = recordDriverTaskNotification(
      this.auditNotificationService,
      bundle.task.driverId,
      {
        tenantId: bundle.order.tenantId,
        channel: "driver_task",
        title: "Driver task assigned",
        message: `Driver ${bundle.task.driverId} received task ${bundle.task.taskId} for order ${bundle.order.orderNo}.`,
        status: "unread",
      },
    );
    this.recordAudit(
      {
        actorId: null,
        actorType: "system",
        tenantId: null,
        moduleName: "dispatch",
        actionName: "assign_dispatch",
        resourceType: "dispatch_assignment",
        resourceId: bundle.assignment.assignmentId,
        newValuesSummary: {
          dispatchJobId: bundle.dispatchJob.dispatchJobId,
          vehicleId: bundle.assignment.vehicleId,
          driverId: bundle.assignment.driverId,
        },
      },
      requestId,
    );
    if (persistChanges) {
      this.persistChanges(
        {
          orders: [bundle.order],
          dispatchJobs: [bundle.dispatchJob],
          dispatchAssignments: [bundle.assignment],
          driverTasks: [bundle.task],
          dispatchAttempts: [bundle.dispatchAttempt],
          dispatchTraceLogs: bundle.traceLogs,
          ...(bundle.passengerDisclosureSnapshot
            ? {
                passengerDisclosureSnapshots: [
                  bundle.passengerDisclosureSnapshot,
                ],
              }
            : {}),
          ...(bundle.consumerNotificationOutbox
            ? {
                consumerNotificationOutbox: [bundle.consumerNotificationOutbox],
              }
            : {}),
        },
        "assign_dispatch",
      );
    }
    this.ownedMobilityTaskEventsService.publishTaskAssigned(
      bundle.task,
      bundle.order,
      requestId,
    );
    this.opsDispatchEventsService?.publishDispatchJobUpdated(
      bundle.order.orderId,
      bundle.dispatchJob,
      requestId,
    );

    return this.afterMaybePromise(notification, () => ({
      assignmentId: bundle.assignment.assignmentId,
      status: bundle.assignment.status,
      taskId: bundle.task.taskId,
    }));
  }

  private replayDriverCompletion(
    task: DriverTaskRecord,
    order: OwnedOrderRecord,
    requestId: string,
  ): DriverTaskRecord | null {
    if (
      task.status === "completed" &&
      this.hasDriverTaskTraceRequestId(
        order.orderId,
        task.taskId,
        "driver.completed_trip",
        requestId,
      )
    ) {
      return this.cloneTask(task);
    }

    if (
      task.status === "proof_pending" &&
      this.hasDriverTaskTraceRequestId(
        order.orderId,
        task.taskId,
        "driver.proof_pending",
        requestId,
      )
    ) {
      return this.cloneTask(task);
    }

    return null;
  }

  private async replayDriverCompletionFromRepository(
    tx: OwnedMobilityQueryExecutor,
    task: DriverTaskRecord,
    order: OwnedOrderRecord,
    requestId: string,
  ): Promise<DriverTaskRecord | null> {
    if (task.status === "completed") {
      const matched =
        await this.ownedMobilityRepository!.hasDriverTaskTraceRequestId(
          tx,
          order.orderId,
          task.taskId,
          "driver.completed_trip",
          requestId,
        );
      if (matched) {
        return this.cloneTask(task);
      }
    }

    if (task.status === "proof_pending") {
      const matched =
        await this.ownedMobilityRepository!.hasDriverTaskTraceRequestId(
          tx,
          order.orderId,
          task.taskId,
          "driver.proof_pending",
          requestId,
        );
      if (matched) {
        return this.cloneTask(task);
      }
    }

    return null;
  }

  private hasDriverTaskTraceRequestId(
    orderId: string,
    taskId: string,
    eventType: string,
    requestId: string,
  ): boolean {
    return this.dispatchTraceLogs.some(
      (traceLog) =>
        traceLog.orderId === orderId &&
        traceLog.eventType === eventType &&
        traceLog.details?.taskId === taskId &&
        traceLog.details?.requestId === requestId,
    );
  }

  private cloneTraceLog(
    traceLog: DispatchTraceLogRecord,
  ): DispatchTraceLogRecord {
    const clonedTraceLog: DispatchTraceLogRecord = {
      ...traceLog,
    };

    if (traceLog.details) {
      clonedTraceLog.details = { ...traceLog.details };
    }

    return clonedTraceLog;
  }

  private persistChanges(
    changes: {
      orders?: readonly OwnedOrderRecord[];
      dispatchJobs?: readonly DispatchJobRecord[];
      dispatchAttempts?: readonly DispatchAttemptRecord[];
      dispatchAssignments?: readonly DispatchAssignmentRecord[];
      driverTasks?: readonly DriverTaskRecord[];
      dispatchTraceLogs?: readonly DispatchTraceLogRecord[];
      passengerDisclosureSnapshots?: readonly PassengerDispatchDisclosureSnapshot[];
      consumerNotificationOutbox?: readonly ConsumerNotificationOutboxRecord[];
    },
    context: string,
  ) {
    if (!this.ownedMobilityRepository) {
      return;
    }

    const persistPayload: {
      orders?: OwnedOrderRecord[];
      dispatchJobs?: DispatchJobRecord[];
      dispatchAttempts?: DispatchAttemptRecord[];
      dispatchAssignments?: DispatchAssignmentRecord[];
      driverTasks?: DriverTaskRecord[];
      dispatchTraceLogs?: DispatchTraceLogRecord[];
      passengerDisclosureSnapshots?: PassengerDispatchDisclosureSnapshot[];
      consumerNotificationOutbox?: ConsumerNotificationOutboxRecord[];
    } = {};

    if (changes.orders) {
      persistPayload.orders = changes.orders.map((order) =>
        this.cloneOrder(order),
      );
    }
    if (changes.dispatchJobs) {
      persistPayload.dispatchJobs = changes.dispatchJobs.map((job) => ({
        ...job,
      }));
    }
    if (changes.dispatchAttempts) {
      persistPayload.dispatchAttempts = changes.dispatchAttempts.map(
        (attempt) => ({
          ...attempt,
        }),
      );
    }
    if (changes.dispatchAssignments) {
      persistPayload.dispatchAssignments = changes.dispatchAssignments.map(
        (assignment) => ({ ...assignment }),
      );
    }
    if (changes.driverTasks) {
      persistPayload.driverTasks = changes.driverTasks.map((task) =>
        this.cloneTask(task),
      );
    }
    if (changes.dispatchTraceLogs) {
      persistPayload.dispatchTraceLogs = changes.dispatchTraceLogs.map(
        (traceLog) => this.cloneTraceLog(traceLog),
      );
    }
    if (changes.passengerDisclosureSnapshots) {
      persistPayload.passengerDisclosureSnapshots =
        changes.passengerDisclosureSnapshots.map((snapshot) =>
          this.clonePassengerDisclosureSnapshot(snapshot),
        );
    }
    if (changes.consumerNotificationOutbox) {
      persistPayload.consumerNotificationOutbox =
        changes.consumerNotificationOutbox.map((outbox) => ({
          ...outbox,
          payload: { ...outbox.payload },
        }));
    }

    const pending = this.ownedMobilityRepository.persistChanges(persistPayload);
    this.pendingWorkflowWrites.add(pending);
    void pending.then(
      () => this.pendingWorkflowWrites.delete(pending),
      (error: unknown) => {
        this.pendingWorkflowWrites.delete(pending);
        this.ownedMobilityRepository!.reportPersistenceFailure(error, context);
      },
    );
    return pending;
  }

  private async persistChangesRequired(
    changes: {
      orders?: readonly OwnedOrderRecord[];
      dispatchJobs?: readonly DispatchJobRecord[];
      dispatchAttempts?: readonly DispatchAttemptRecord[];
      dispatchAssignments?: readonly DispatchAssignmentRecord[];
      driverTasks?: readonly DriverTaskRecord[];
      dispatchTraceLogs?: readonly DispatchTraceLogRecord[];
      passengerDisclosureSnapshots?: readonly PassengerDispatchDisclosureSnapshot[];
      consumerNotificationOutbox?: readonly ConsumerNotificationOutboxRecord[];
    },
    context: string,
    options?: { atomic?: boolean },
  ) {
    if (!this.ownedMobilityRepository) {
      return;
    }

    const persistPayload: {
      orders?: OwnedOrderRecord[];
      dispatchJobs?: DispatchJobRecord[];
      dispatchAttempts?: DispatchAttemptRecord[];
      dispatchAssignments?: DispatchAssignmentRecord[];
      driverTasks?: DriverTaskRecord[];
      dispatchTraceLogs?: DispatchTraceLogRecord[];
      passengerDisclosureSnapshots?: PassengerDispatchDisclosureSnapshot[];
      consumerNotificationOutbox?: ConsumerNotificationOutboxRecord[];
    } = {};

    if (changes.orders) {
      persistPayload.orders = changes.orders.map((order) =>
        this.cloneOrder(order),
      );
    }
    if (changes.dispatchJobs) {
      persistPayload.dispatchJobs = changes.dispatchJobs.map((job) => ({
        ...job,
      }));
    }
    if (changes.dispatchAttempts) {
      persistPayload.dispatchAttempts = changes.dispatchAttempts.map(
        (attempt) => ({
          ...attempt,
        }),
      );
    }
    if (changes.dispatchAssignments) {
      persistPayload.dispatchAssignments = changes.dispatchAssignments.map(
        (assignment) => ({ ...assignment }),
      );
    }
    if (changes.driverTasks) {
      persistPayload.driverTasks = changes.driverTasks.map((task) =>
        this.cloneTask(task),
      );
    }
    if (changes.dispatchTraceLogs) {
      persistPayload.dispatchTraceLogs = changes.dispatchTraceLogs.map(
        (traceLog) => this.cloneTraceLog(traceLog),
      );
    }
    if (changes.passengerDisclosureSnapshots) {
      persistPayload.passengerDisclosureSnapshots =
        changes.passengerDisclosureSnapshots.map((snapshot) =>
          this.clonePassengerDisclosureSnapshot(snapshot),
        );
    }
    if (changes.consumerNotificationOutbox) {
      persistPayload.consumerNotificationOutbox =
        changes.consumerNotificationOutbox.map((outbox) => ({
          ...outbox,
          payload: { ...outbox.payload },
        }));
    }

    const repository = this.ownedMobilityRepository;
    const pending =
      options?.atomic && repository.isEnabled()
        ? repository.withTransaction((tx) =>
            repository.persistOrderWorkflow(tx, persistPayload),
          )
        : repository.persistChanges(persistPayload);
    const tracked = pending.then(
      () => undefined,
      () => undefined,
    );
    this.pendingWorkflowWrites.add(tracked);
    try {
      await pending;
    } catch (error) {
      repository.reportPersistenceFailure(error, context);
      throw error;
    } finally {
      this.pendingWorkflowWrites.delete(tracked);
    }
  }

  private async recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId"> & {
      auditId?: string;
    },
    requestId?: string,
  ): Promise<AuditLogRecord | undefined> {
    const requestIdValue = requestId ?? randomUUID();
    const auditId =
      input.auditId ??
      generateDeterministicUuid(
        "owned_mobility_audit",
        `${input.actionName}:${input.resourceType}:${input.resourceId ?? ""}:${requestIdValue}`,
      );
    const auditInput = {
      ...input,
      auditId,
      requestId: requestIdValue,
    };
    if (this.auditNotificationService) {
      if (
        typeof this.auditNotificationService.recordAuditLogAsync === "function"
      ) {
        return await this.auditNotificationService.recordAuditLogAsync(
          auditInput,
        );
      }
      return this.auditNotificationService.recordAuditLog(auditInput);
    }
    return undefined;
  }

  private recordReservationEscalationNotifications(
    order: OwnedOrderRecord,
    dispatchJobId: string,
  ) {
    this.auditNotificationService.recordNotification({
      tenantId: order.tenantId,
      channel: "ops_notice",
      title: "Reservation scheduler escalation",
      message: `Reservation order ${order.orderNo} escalated after ${dispatchJobId} exhausted eligible supply.`,
      status: "unread",
    });
    this.auditNotificationService.recordNotification({
      tenantId: order.tenantId,
      channel: "tenant_sla",
      title: "Reservation dispatch requires follow-up",
      message: `Booking ${order.bookingId ?? order.orderId} needs manual dispatch follow-up.`,
      status: "unread",
    });
  }

  private async applyApprovalRequestResolutionToOrder(
    request: TenantBookingApprovalRequestRecord,
    order: OwnedOrderRecord,
    tx: OwnedMobilityQueryExecutor | null,
  ) {
    const previousApprovalState = order.approvalState;
    const now = new Date().toISOString();

    if (request.status === "approved") {
      order.approvalState = "approved";
      order.approvalRequestIds = [];
    } else if (request.status === "rejected") {
      order.approvalState = "rejected";
      order.approvalRequestIds = [];
      order.status = "cancelled";
      order.cancelledAt = order.cancelledAt ?? now;
      order.cancelReason = order.cancelReason ?? "booking_approval_rejected";
    } else {
      // pending (incl. P1 manual escalation that rotates approvers but keeps the
      // request actionable) and any other non-terminal status keep the booking
      // referencing the live approval request so the rotated approvers can act.
      order.approvalState = "pending";
      order.approvalRequestIds = [request.approvalRequestId];
    }

    order.updatedAt = now;
    let quotaRelease: Awaited<
      ReturnType<TenantPartnerService["prepareTenantQuotaRelease"]>
    > | null = null;
    if (tx && this.ownedMobilityRepository?.isEnabled()) {
      order.aggregateVersion =
        await this.ownedMobilityRepository.updateOrderWithCas(
          tx,
          order,
          order.aggregateVersion!,
        );
      if (
        request.status === "rejected" &&
        this.tenantPartnerService?.isPersistenceEnabled()
      ) {
        quotaRelease =
          await this.tenantPartnerService.prepareTenantQuotaRelease(tx, {
            tenantId: request.tenantId,
            bookingId: request.bookingId,
          });
      }
    } else if (request.status === "rejected" && this.tenantPartnerService) {
      await this.tenantPartnerService.releaseTenantQuota({
        tenantId: request.tenantId,
        bookingId: request.bookingId,
      });
    }
    return { order, previousApprovalState, quotaRelease };
  }

  private evaluateTenantBookingGovernance(params: {
    tx?: OwnedMobilityQueryExecutor | null;
    order: OwnedOrderRecord;
    operation: "create" | "update";
    previousOrder?: OwnedOrderRecord;
    requestId?: string;
    afterCommit?: Array<() => void | Promise<void>>;
  }): MaybePromise<TenantApprovalEvaluationResult | null> {
    if (
      !this.tenantPartnerService ||
      !params.order.tenantId ||
      !params.order.bookingId ||
      !params.order.reservationWindowStart
    ) {
      return null;
    }

    const tenant = this.tenantPartnerService;
    const tenantId = params.order.tenantId;
    const bookingId = params.order.bookingId;
    const reservationWindowStart = params.order.reservationWindowStart;
    const inputSnapshot = this.buildTenantBookingApprovalInputSnapshot(
      params.order,
    );
    const createQuotaPreview = params.previousOrder
      ? null
      : tenant.previewBookingQuotaImpact(tenantId, {
          bookingId: bookingId,
          costCenterCode: params.order.costCenter,
          estimatedAmountMinor: params.order.quotedFare?.amountMinor ?? null,
          ...(params.order.quotedFare?.currency
            ? { currency: params.order.quotedFare.currency }
            : {}),
          reservationWindowStart: reservationWindowStart,
        });
    const updateQuota = params.previousOrder
      ? tenant.prepareBookingQuotaUpdate(
          params.tx ?? null,
          params.previousOrder,
          params.order,
          params.tx ? params.afterCommit : undefined,
        )
      : null;
    return this.afterMaybePromise(updateQuota, (preparedUpdate) => {
      const quotaPreview = preparedUpdate ?? createQuotaPreview!;
      const evaluation = tenant.evaluateApprovalRules(
        tenantId,
        {
          subject: {
            subjectType: "booking",
            bookingId: bookingId,
            draftId: null,
            operation: params.operation,
          },
          inputSnapshot,
          quotaImpacts: quotaPreview.impacts,
        },
        params.requestId,
        params.tx ? params.afterCommit : undefined,
      );
      const matchedRules = evaluation.matchedRules ?? [];
      const blockedByRule = matchedRules.some(
        (rule) => rule.action === "block",
      );

      if (evaluation.outcome?.blocked && blockedByRule) {
        return evaluation;
      }

      return this.afterMaybePromise(
        preparedUpdate
          ? preparedUpdate.persist()
          : this.afterMaybePromise(
              tenant.reserveTenantQuota(
                params.tx ?? null,
                {
                  tenantId: tenantId,
                  bookingId: bookingId,
                  evaluationId:
                    evaluation.evaluationId ?? `approval-eval-${randomUUID()}`,
                  reservationWindowStart: reservationWindowStart,
                  costCenterCode: params.order.costCenter,
                  estimatedAmountMinor:
                    params.order.quotedFare?.amountMinor ?? null,
                  ...(params.order.quotedFare?.currency
                    ? { currency: params.order.quotedFare.currency }
                    : {}),
                },
                params.tx ? params.afterCommit : undefined,
              ),
              () => {},
            ),
        () => evaluation,
      );
    });
  }

  private createApprovalRequestForOrder(params: {
    tx?: OwnedMobilityQueryExecutor | null;
    order: OwnedOrderRecord;
    evaluation: TenantApprovalEvaluationResult | null;
    requestId?: string;
    afterCommit?: Array<() => void | Promise<void>>;
  }): MaybePromise<TenantBookingApprovalRequestRecord | null> {
    if (
      !this.tenantPartnerService ||
      !params.order.tenantId ||
      !params.order.bookingId ||
      !params.evaluation?.outcome?.approvalRequired
    ) {
      return null;
    }

    return this.tenantPartnerService.createBookingApprovalRequest({
      tx: params.tx ?? null,
      ...(params.tx && params.afterCommit
        ? { afterCommit: params.afterCommit }
        : {}),
      tenantId: params.order.tenantId,
      bookingId: params.order.bookingId,
      orderId: params.order.orderId,
      evaluationSnapshot: params.evaluation,
      ...(params.requestId ? { requestId: params.requestId } : {}),
    });
  }

  private cancelApprovalRequestsForReevaluation(params: {
    tx?: OwnedMobilityQueryExecutor | null;
    order: OwnedOrderRecord;
    requestId?: string;
    afterCommit?: Array<() => void | Promise<void>>;
  }): MaybePromise<TenantBookingApprovalRequestRecord[]> {
    if (
      !this.tenantPartnerService ||
      !params.order.tenantId ||
      !params.order.bookingId
    ) {
      return [];
    }

    return this.tenantPartnerService.cancelApprovalRequestsForReevaluation({
      tx: params.tx ?? null,
      ...(params.tx && params.afterCommit
        ? { afterCommit: params.afterCommit }
        : {}),
      tenantId: params.order.tenantId,
      bookingId: params.order.bookingId,
      approvalRequestIds: params.order.approvalRequestIds,
      ...(params.requestId ? { requestId: params.requestId } : {}),
    });
  }

  private buildTenantBookingApprovalInputSnapshot(
    order: OwnedOrderRecord,
  ): TenantApprovalEvaluationInputSnapshot {
    return {
      costCenterCode: order.costCenter,
      businessDispatchSubtype: order.businessDispatchSubtype,
      reservationWindowStart: order.reservationWindowStart,
      reservationWindowEnd: order.reservationWindowEnd,
      passengerId: order.passenger.passengerId ?? null,
      passengerRole: order.passenger.roles?.[0] ?? null,
      amountMinor: order.quotedFare?.amountMinor ?? null,
      currency: order.quotedFare?.currency ?? null,
      vehiclePreference: order.vehiclePreference,
      partnerEntrySlug: order.partnerEntrySlug,
      eligibilityVerificationId: order.eligibilityVerificationId,
      signoffRequired: order.proofRequirements.signoffRequired,
      expenseProofRequired: order.proofRequirements.expenseProofRequired,
    };
  }

  private resolveApprovalStateFromEvaluation(
    evaluation: TenantApprovalEvaluationResult | null,
  ): TenantBookingApprovalState {
    if (!evaluation) {
      return "not_required";
    }
    if (evaluation.outcome?.blocked) {
      return "blocked";
    }
    if (evaluation.outcome?.approvalRequired) {
      return "pending";
    }
    return "not_required";
  }

  private recordBookingApprovalStateChanged(
    order: OwnedOrderRecord,
    previousState: TenantBookingApprovalState,
    requestId?: string,
  ) {
    if (order.approvalState === previousState) {
      return;
    }

    this.recordAudit(
      {
        actorId: null,
        actorType: "tenant_admin",
        tenantId: order.tenantId,
        moduleName: "order",
        actionName: "booking.approval_state.changed",
        resourceType: "booking",
        resourceId: order.bookingId ?? order.orderId,
        newValuesSummary: {
          orderId: order.orderId,
          previousState,
          approvalState: order.approvalState,
          approvalRequestIds: order.approvalRequestIds,
        },
      },
      requestId,
    );
  }

  private refreshPassengerDisclosureSnapshot(
    order: OwnedOrderRecord,
    persistChanges = true,
    options?: {
      channel?: PassengerDisclosureChannel;
    },
  ): MaybePromise<OwnedOrderRecord> {
    if (
      !this.sandboxDispatchGateService ||
      !order.bookingId ||
      !order.businessDispatchSubtype
    ) {
      return order;
    }

    return this.afterMaybePromise(
      this.sandboxDispatchGateService.resolvePassengerDisclosureForBooking({
        tenantId: order.tenantId,
        businessDispatchSubtype: order.businessDispatchSubtype,
        partnerEntrySlug: order.partnerEntrySlug,
        channel: this.resolvePassengerDisclosureChannel(
          order,
          undefined,
          options?.channel,
        ),
      }),
      (resolvedDisclosure) => {
        const previous = order.passengerDisclosure;
        const canReuseAcknowledgement =
          resolvedDisclosure !== null &&
          this.canReusePassengerDisclosureAcknowledgement(
            previous,
            resolvedDisclosure,
          );
        const nextDisclosure =
          resolvedDisclosure === null
            ? null
            : {
                ...resolvedDisclosure,
                acknowledgedAt:
                  canReuseAcknowledgement && previous
                    ? previous.acknowledgedAt
                    : null,
                acknowledgementRecordId: canReuseAcknowledgement
                  ? (previous?.acknowledgementRecordId ?? null)
                  : null,
              };

        if (this.samePassengerDisclosure(previous, nextDisclosure)) {
          return order;
        }

        order.passengerDisclosure = nextDisclosure;
        order.updatedAt = new Date().toISOString();
        if (persistChanges) {
          this.persistChanges(
            {
              orders: [order],
            },
            "refresh_passenger_disclosure",
          );
        }
        return order;
      },
    );
  }

  private samePassengerDisclosure(
    left: PassengerDisclosureRequirementSnapshot | null,
    right: PassengerDisclosureRequirementSnapshot | null,
  ) {
    if (left === right) {
      return true;
    }
    if (!left || !right) {
      return false;
    }
    return (
      left.channel === right.channel &&
      left.policyId === right.policyId &&
      left.policyVersion === right.policyVersion &&
      left.messageCode === right.messageCode &&
      left.requiresAcknowledgement === right.requiresAcknowledgement &&
      left.acknowledgementMode === right.acknowledgementMode &&
      left.acknowledgedAt === right.acknowledgedAt &&
      left.acknowledgementRecordId === right.acknowledgementRecordId
    );
  }

  private canReusePassengerDisclosureAcknowledgement(
    previous: PassengerDisclosureRequirementSnapshot | null | undefined,
    next: PassengerDisclosureRequirementSnapshot,
  ) {
    if (!previous) {
      return false;
    }
    return (
      previous.channel === next.channel &&
      previous.policyId === next.policyId &&
      previous.policyVersion === next.policyVersion &&
      previous.messageCode === next.messageCode &&
      previous.requiresAcknowledgement === next.requiresAcknowledgement &&
      previous.acknowledgementMode === next.acknowledgementMode
    );
  }

  private resolvePassengerDisclosureChannel(
    order: Pick<
      OwnedOrderRecord,
      "partnerEntrySlug" | "orderSource" | "passengerDisclosure"
    >,
    identity?: BootstrapRequestIdentity | null,
    explicitChannel?: PassengerDisclosureChannel,
  ): PassengerDisclosureChannel {
    if (explicitChannel) {
      return explicitChannel;
    }
    if (
      identity?.actorType === "ops_user" ||
      identity?.actorType === "platform_admin"
    ) {
      return "ops_console";
    }
    if (order.orderSource === "phone") {
      return "call_center";
    }
    if (order.partnerEntrySlug) {
      return "partner_portal";
    }
    if (order.passengerDisclosure?.channel === "ops_console") {
      return "ops_console";
    }
    return "tenant_portal";
  }

  private resolvePassengerDisclosureAcknowledgementActor(
    identity?: BootstrapRequestIdentity | null,
  ) {
    if (identity?.actorType === "tenant_admin" && identity.actorId) {
      return {
        actorType: "tenant_admin" as const,
        actorRef: identity.actorId,
      };
    }
    if (identity?.actorType === "ops_user" && identity.actorId) {
      return {
        actorType: "ops_user" as const,
        actorRef: identity.actorId,
      };
    }

    return {
      actorType: "passenger" as const,
      actorRef: null,
    };
  }

  private captureTenantGovernanceSnapshot() {
    return (
      this.tenantPartnerService?.createGovernanceMutationSnapshot?.() ?? null
    );
  }

  private restoreTenantGovernanceSnapshot(
    snapshot: ReturnType<
      TenantPartnerService["createGovernanceMutationSnapshot"]
    > | null,
  ) {
    if (snapshot && this.tenantPartnerService) {
      this.tenantPartnerService.restoreGovernanceMutationSnapshot?.(snapshot);
    }
  }

  private restoreOrderSnapshot(snapshot: OwnedOrderRecord) {
    this.orders = [
      this.cloneOrder(snapshot),
      ...this.orders.filter(
        (candidate) => candidate.orderId !== snapshot.orderId,
      ),
    ];
  }

  private withRollback<T>(
    run: () => MaybePromise<T>,
    rollback: () => void,
  ): MaybePromise<T> {
    try {
      const result = run();
      if (result instanceof Promise) {
        return result.catch((error) => {
          rollback();
          throw error;
        });
      }
      return result;
    } catch (error) {
      rollback();
      throw error;
    }
  }

  private afterMaybePromise<T, TResult>(
    value: MaybePromise<T>,
    next: (value: T) => MaybePromise<TResult>,
  ): MaybePromise<TResult> {
    if (value instanceof Promise) {
      return value.then((resolved) => next(resolved));
    }
    return next(value);
  }

  private mapOrderToBooking(order: OwnedOrderRecord): BookingRecord {
    if (!order.bookingId || !order.tenantId) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "BOOKING_NOT_FOUND",
        "Booking was not found.",
        {
          orderId: order.orderId,
        },
      );
    }

    const bookingType = order.bookingType ?? "oneway";
    const businessDispatchSubtype =
      order.businessDispatchSubtype ?? "enterprise_dispatch";
    const reservationWindowStart =
      order.reservationWindowStart ?? order.createdAt;
    const reservationWindowEnd =
      order.reservationWindowEnd ?? reservationWindowStart;

    if (!reservationWindowStart || !reservationWindowEnd) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "BOOKING_NOT_FOUND",
        "Booking was not found.",
        {
          orderId: order.orderId,
        },
      );
    }

    const complianceGates = this.listComplianceGatesForOrder(order);
    return {
      ...(order.partnerBookingDetails
        ? {
            partnerBookingDetails: structuredClone(order.partnerBookingDetails),
          }
        : {}),
      bookingId: order.bookingId,
      orderId: order.orderId,
      tenantId: order.tenantId,
      partnerId: order.partnerId ?? null,
      partnerProgramId: order.partnerProgramId ?? null,
      partnerEntrySlug: order.partnerEntrySlug ?? null,
      eligibilityVerificationId: order.eligibilityVerificationId ?? null,
      issuerAuthorizationRef: order.issuerAuthorizationRef ?? null,
      passengerDisclosure: order.passengerDisclosure ?? null,
      status:
        order.status === "cancelled"
          ? "cancelled"
          : order.status === "completed"
            ? "completed"
            : "active",
      serviceBucket: "business_dispatch",
      businessDispatchSubtype,
      bookingType,
      reservationWindowStart,
      reservationWindowEnd,
      recurrenceRule: order.recurrenceRule ?? null,
      modifiableUntil: order.modifiableUntil ?? null,
      cancelableUntil: order.cancelableUntil ?? null,
      pickup: order.pickup ? { ...order.pickup } : { address: "" },
      dropoff: order.dropoff ? { ...order.dropoff } : { address: "" },
      passenger: order.passenger
        ? { ...order.passenger }
        : { name: "", phone: "" },
      bookedBy: order.bookedBy ? { ...order.bookedBy } : null,
      onsiteContact: order.onsiteContact ? { ...order.onsiteContact } : null,
      costCenter: order.costCenter ?? null,
      vehiclePreference: order.vehiclePreference ?? null,
      benefitReference: order.benefitReference ?? null,
      direction: order.direction ?? null,
      flightNo: order.flightNo ?? null,
      terminal: order.terminal ?? null,
      luggageCount: order.luggageCount ?? null,
      notes: order.notes ?? null,
      quotedFare: order.quotedFare ? { ...order.quotedFare } : null,
      quotedFareSource: order.quotedFareSource ?? null,
      quotedFareRuleVersion: order.quotedFareRuleVersion ?? null,
      manualFareOverride: order.manualFareOverride
        ? { ...order.manualFareOverride }
        : null,
      approvalState: order.approvalState ?? "not_required",
      approvalRequestIds: Array.isArray(order.approvalRequestIds)
        ? [...order.approvalRequestIds]
        : [],
      complianceGates,
      orderStatus: order.status,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt ?? order.createdAt,
    };
  }

  requireOrder(orderId: string) {
    const order = this.orders.find(
      (candidateOrder) => candidateOrder.orderId === orderId,
    );
    if (!order) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "ORDER_NOT_FOUND",
        "Order was not found.",
        {
          orderId,
        },
      );
    }
    return order;
  }

  private requireBookingOrder(bookingId: string, tenantId?: string) {
    const order = this.orders.find(
      (candidateOrder) =>
        candidateOrder.bookingId === bookingId &&
        (tenantId === undefined || candidateOrder.tenantId === tenantId),
    );
    if (!order) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "BOOKING_NOT_FOUND",
        "Booking was not found.",
        {
          bookingId,
          ...(tenantId ? { tenantId } : {}),
        },
      );
    }
    return order;
  }

  requireDispatchJob(dispatchJobId: string) {
    const dispatchJob = this.dispatchJobs.find(
      (candidateJob) => candidateJob.dispatchJobId === dispatchJobId,
    );
    if (!dispatchJob) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "DISPATCH_JOB_NOT_FOUND",
        "Dispatch job was not found.",
        {
          dispatchJobId,
        },
      );
    }
    return dispatchJob;
  }

  requireAssignment(assignmentId: string) {
    const assignment = this.dispatchAssignments.find(
      (candidateAssignment) =>
        candidateAssignment.assignmentId === assignmentId,
    );
    if (!assignment) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "ASSIGNMENT_NOT_FOUND",
        "Dispatch assignment was not found.",
        {
          assignmentId,
        },
      );
    }
    return assignment;
  }

  requireTask(taskId: string) {
    const task = this.driverTasks.find(
      (candidateTask) => candidateTask.taskId === taskId,
    );
    if (!task) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "DRIVER_TASK_NOT_FOUND",
        "Driver task was not found.",
        {
          taskId,
        },
      );
    }
    return task;
  }

  private findLatestOpenDispatchJob(orderId: string) {
    return this.dispatchJobs.find(
      (dispatchJob) =>
        dispatchJob.orderId === orderId && dispatchJob.status !== "closed",
    );
  }

  private findLatestActiveAssignment(orderId: string) {
    return this.dispatchAssignments.find(
      (assignment) =>
        assignment.orderId === orderId &&
        ["assigned", "accepted"].includes(assignment.status),
    );
  }

  private findTaskByAssignmentId(assignmentId: string) {
    return (
      this.driverTasks.find((task) => task.assignmentId === assignmentId) ??
      null
    );
  }

  private bookingRequirementCandidateAllowed(
    order: Pick<
      OwnedOrderRecord,
      | "bookingRequirements"
      | "serviceSelection"
      | "businessDispatchSubtype"
      | "partnerBookingDetails"
      | "luggageCount"
    >,
    vehicleId: string,
    preparedVehicleForms?: ReadonlyMap<string, VehicleForm | null>,
  ): boolean {
    const travelDetails =
      order.businessDispatchSubtype === "travel_agency_transfer" &&
      order.partnerBookingDetails?.subtype === "travel_agency_transfer"
        ? order.partnerBookingDetails
        : null;
    const travelPassengers = travelDetails?.groupSize;
    const travelLuggage =
      order.businessDispatchSubtype === "travel_agency_transfer"
        ? order.luggageCount
        : null;
    // Compare only this booking's declared load. Legacy absent demands stay
    // absent; planned tour/vehicle metadata is not actual vehicle capacity.
    const needsTravelLuggageCapacity =
      travelLuggage != null && travelLuggage > 0;
    const hasTravelLoad =
      travelPassengers != null || needsTravelLuggageCapacity;
    if (!order.bookingRequirements && !order.serviceSelection && !hasTravelLoad)
      return true;
    const capability =
      this.vehicleEligibilityService?.resolveRuntimeVehicleCapability(
        vehicleId,
      ) ?? null;
    if (
      hasTravelLoad &&
      (!capability?.active ||
        (travelPassengers != null &&
          (!Number.isInteger(capability.seatCount) ||
            capability.seatCount < travelPassengers)) ||
        (needsTravelLuggageCapacity &&
          (!Number.isInteger(capability.luggageCapacity) ||
            capability.luggageCapacity < travelLuggage)))
    )
      return false;
    const vehicleForm = preparedVehicleForms
      ? (preparedVehicleForms.get(vehicleId) ?? null)
      : capability?.vehicleForm;
    if (
      order.serviceSelection?.accessible &&
      (!capability?.active || vehicleForm !== "accessible")
    )
      return false;
    return (
      !order.bookingRequirements ||
      bookingRequirementFailures(order.bookingRequirements, capability)
        .length === 0
    );
  }

  private assertBookingRequirementCandidate(
    order: Pick<
      OwnedOrderRecord,
      | "bookingRequirements"
      | "serviceSelection"
      | "businessDispatchSubtype"
      | "partnerBookingDetails"
      | "luggageCount"
    >,
    vehicleId: string,
    preparedVehicleForms?: ReadonlyMap<string, VehicleForm | null>,
  ) {
    if (
      !this.bookingRequirementCandidateAllowed(
        order,
        vehicleId,
        preparedVehicleForms,
      )
    ) {
      throw new ApiRequestError(
        409,
        "BOOKING_REQUIREMENTS_NOT_MET",
        "Vehicle no longer satisfies booking requirements.",
        { vehicleId },
      );
    }
  }

  private isOwnedMatching(order: OwnedOrderRecord) {
    return (
      order.orderDomain === "owned" &&
      order.runtimeProfileCode !== "multi_taxi_direct" &&
      (order.serviceBucket === "standard_taxi" ||
        order.serviceBucket === "business_dispatch") &&
      !this.forwarderSourceMap.has(order.orderId)
    );
  }

  // Candidate selection may predate a change in the driver's position or
  // preferences. Only autonomous offers carry a round on their assignment.
  private recheckOfferRadius(
    { assignment, order }: DispatchAssignmentBundle,
    tx?: OwnedMobilityQueryExecutor,
  ): MaybePromise<void> {
    const settings = this.driverSettingsService;
    if (
      !assignment.assignmentVersion ||
      !settings ||
      !this.isOwnedMatching(order)
    )
      return;
    const { driverId } = assignment;
    return settings.readForDispatch([driverId], tx).then(async (rows) => {
      const currentLocation = tx
        ? await lockDispatchLocation(tx, driverId)
        : (this.regulatoryRegistryService
            .listLatestDriverLocations()
            .find((location) => location.driverId === driverId) ?? null);
      const preference = tx
        ? rows.get(driverId)
        : settings.getSettings(driverId);
      if (
        !withinOwnedDispatchRadius(
          order.pickup,
          { driverId, currentLocation },
          preference?.maxAcceptRadius,
        )
      )
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT",
          "The driver is no longer within the matching radius.",
          { driverId, reasonCodes: ["OUTSIDE_DISPATCH_RADIUS"] },
        );
    });
  }

  // Ops' manual picker and explicit assign/reassign retain their existing
  // eligibility checks. Only automated matching consumes this preference.
  private automaticDispatchCandidates(
    order: OwnedOrderRecord,
  ): MaybePromise<DispatchCandidate[]> {
    if (!this.isOwnedMatching(order) || !this.driverSettingsService)
      return this.listEligibleDispatchCandidates(order);
    return this.matchWithinDriverRadius(order, this.driverSettingsService);
  }

  private async matchWithinDriverRadius(
    order: OwnedOrderRecord,
    settings: DriverSettingsService,
  ) {
    await this.regulatoryRegistryService.prepareDispatchSupply(
      order.serviceBucket,
    );
    const candidates = this.listEligibleDispatchCandidates(order);
    const preferences = await settings.readForDispatch(
      candidates.map((candidate) => candidate.driverId),
    );
    return candidates.filter((candidate) =>
      withinOwnedDispatchRadius(
        order.pickup,
        candidate,
        preferences.get(candidate.driverId)?.maxAcceptRadius,
      ),
    );
  }

  private listEligibleDispatchCandidates(order: OwnedOrderRecord) {
    const destination = this.resolvePickupEtaDestination(order);
    const operatingAuthorizationId =
      order.operatingAuthorizationId?.trim() || null;
    const hasOperatorContext = Boolean(operatingAuthorizationId);
    const suppressionTarget = this.resolveOrderMatchingSuppressionTarget(order);
    const requiresExplicitSuppressionContext =
      hasOperatorContext || suppressionTarget.platformCode !== "drts";
    const nowMs = Date.now();
    const candidates = this.vehicleEligibilityService
      ? this.vehicleEligibilityService.listEligibleSupply(
          this.vehicleEligibilityService.resolveServiceProductForOwnedOrder(
            order,
          ),
          {
            destination,
            ...(suppressionTarget.serviceBucket
              ? { serviceBucketOverride: suppressionTarget.serviceBucket }
              : {}),
            platformCode: suppressionTarget.platformCode,
            failClosedOnUnknownScope: true,
            ...(hasOperatorContext
              ? {
                  operatingAuthorizationId,
                  auditRefusal: true,
                }
              : {}),
          },
        )
      : requiresExplicitSuppressionContext
        ? this.regulatoryRegistryService.getEligibleCandidates(
            order.serviceBucket,
            destination,
            {
              ...(hasOperatorContext
                ? {
                    operatingAuthorizationId,
                    auditRefusal: true,
                  }
                : {}),
              platformCode: suppressionTarget.platformCode,
              failClosedOnUnknownScope: true,
            },
          )
        : this.regulatoryRegistryService.getEligibleCandidates(
            order.serviceBucket,
            destination,
          );
    return candidates
      .filter(
        (candidate) =>
          this.bookingRequirementCandidateAllowed(order, candidate.vehicleId) &&
          this.qualifiedVoiceCandidateAllowed(
            order,
            candidate.vehicleId,
            candidate.driverId,
          ) &&
          !(
            this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
              candidate.driverId,
              nowMs,
              suppressionTarget,
            ) ?? false
          ),
      )
      .map((candidate) => ({
        ...candidate,
        ...(order.bookingQualification
          ? {
              bookingQualification: structuredClone(order.bookingQualification),
            }
          : {}),
        ...(order.serviceSelection
          ? { serviceSelection: { ...order.serviceSelection } }
          : {}),
        ...(order.bookingRequirements
          ? { bookingRequirements: structuredClone(order.bookingRequirements) }
          : {}),
      }));
  }

  private async listDispatchCandidatesWithEligibility(
    dispatchJob: DispatchJobRecord,
    order: OwnedOrderRecord,
    includeIneligible: boolean,
  ): Promise<DispatchCandidate[]> {
    const candidates =
      await this.listDispatchCandidatesWithEligibilityUnfiltered(
        dispatchJob,
        order,
        includeIneligible,
      );
    return this.excludePlatformPresenceBlockedCandidates(candidates);
  }

  // Multi-platform driver presence (busy elsewhere, or disconnected) is not
  // part of the runtime eligibility evaluator's own decision -- it is a
  // dispatch-scoped concern layered on top of whatever candidate list comes
  // back, so it is applied once here regardless of which branch below
  // produced the list.
  private async excludePlatformPresenceBlockedCandidates(
    candidates: DispatchCandidate[],
  ): Promise<DispatchCandidate[]> {
    if (candidates.length === 0) return candidates;
    const blocks = await Promise.all(
      candidates.map(async (candidate) => {
        const [presence, driverReasons] = await Promise.all([
          this.platformPresenceService?.findDispatchBlockingPresence(
            candidate.driverId,
          ),
          this.currentDriverRequirementBlocks(
            candidate.driverId,
            candidate.vehicleId,
          ),
        ]);
        return Boolean(presence) || driverReasons.length > 0;
      }),
    );
    // Applied after the scarcity fallback as well: neither fallback nor
    // includeIneligible can offer a driver currently on leave or untrained.
    return candidates.filter((_candidate, index) => !blocks[index]);
  }

  private async currentDriverRequirementBlocks(
    driverId: string,
    vehicleId: string,
  ): Promise<string[]> {
    if (
      !this.runtimeEligibilityEvaluator ||
      typeof this.runtimeEligibilityEvaluator.assessDriverRequirements !==
        "function"
    ) {
      return [];
    }
    const current =
      await this.runtimeEligibilityEvaluator.assessDriverRequirements(driverId);
    const capability =
      this.vehicleEligibilityService?.resolveRuntimeVehicleCapability(
        vehicleId,
      );
    const trainingRequired = capability ? capability.trainingRequired : true;
    return [
      ...(current.onLeave ? ["DRIVER_ON_LEAVE"] : []),
      ...(trainingRequired &&
      (current.trainingIncomplete || !current.trainingSatisfied)
        ? ["DRIVER_TRAINING_INCOMPLETE"]
        : []),
    ];
  }

  private async listDispatchCandidatesWithEligibilityUnfiltered(
    dispatchJob: DispatchJobRecord,
    order: OwnedOrderRecord,
    includeIneligible: boolean,
  ): Promise<DispatchCandidate[]> {
    if (!this.vehicleEligibilityService || !this.runtimeEligibilityEvaluator) {
      return this.listEligibleDispatchCandidates(order);
    }

    const destination = this.resolvePickupEtaDestination(order);
    const serviceProduct =
      this.vehicleEligibilityService.resolveServiceProductForOwnedOrder(order);
    const operatingAuthorizationId =
      order.operatingAuthorizationId?.trim() || null;
    const hasOperatorContext = Boolean(operatingAuthorizationId);
    const suppressionTarget = this.resolveOrderMatchingSuppressionTarget(order);
    const requiresExplicitSuppressionContext =
      (hasOperatorContext && !includeIneligible) ||
      suppressionTarget.platformCode !== "drts";
    const nowMs = Date.now();
    const candidates = requiresExplicitSuppressionContext
      ? this.regulatoryRegistryService.getEligibleCandidates(
          order.serviceBucket,
          destination,
          {
            ...(hasOperatorContext && !includeIneligible
              ? {
                  operatingAuthorizationId,
                  auditRefusal: true,
                }
              : {}),
            platformCode: suppressionTarget.platformCode,
            failClosedOnUnknownScope: true,
          },
        )
      : this.regulatoryRegistryService.getEligibleCandidates(
          order.serviceBucket,
          destination,
        );
    const sourcePlatform = this.forwarderSourceMap.get(order.orderId) ?? null;

    const evaluatedCandidates = await Promise.all(
      candidates
        .filter(
          (candidate) =>
            this.bookingRequirementCandidateAllowed(
              order,
              candidate.vehicleId,
            ) &&
            this.qualifiedVoiceCandidateAllowed(
              order,
              candidate.vehicleId,
              candidate.driverId,
            ) &&
            !(
              this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
                candidate.driverId,
                nowMs,
                suppressionTarget,
              ) ?? false
            ),
        )
        .map(async (candidate) => {
          const decision = await this.runtimeEligibilityEvaluator!.evaluate({
            orderId: order.orderId,
            dispatchJobId: dispatchJob.dispatchJobId,
            driverId: candidate.driverId,
            vehicleId: candidate.vehicleId,
            serviceProductCode: serviceProduct,
            sourcePlatform,
            currentLocation: candidate.currentLocation ?? null,
            ...(order.bookingRequirements
              ? { bookingRequirements: order.bookingRequirements }
              : {}),
          });
          const exclusivityDecision =
            hasOperatorContext &&
            typeof this.regulatoryRegistryService
              .evaluateVehicleOperatorExclusivity === "function"
              ? this.regulatoryRegistryService.evaluateVehicleOperatorExclusivity(
                  candidate.vehicleId,
                  {
                    operatingAuthorizationId,
                    auditRefusal: true,
                  },
                )
              : null;
          const exclusivityBlocked = Boolean(
            exclusivityDecision && !exclusivityDecision.allowed,
          );
          const hardReasonCodes = [
            ...decision.hardReasonCodes,
            ...(exclusivityBlocked && exclusivityDecision?.reasonCode
              ? [exclusivityDecision.reasonCode]
              : []),
          ];

          return {
            ...candidate,
            ...(order.serviceSelection
              ? { serviceSelection: { ...order.serviceSelection } }
              : {}),
            ...(order.bookingRequirements
              ? {
                  bookingRequirements: structuredClone(
                    order.bookingRequirements,
                  ),
                }
              : {}),
            ...(order.bookingQualification
              ? {
                  bookingQualification: structuredClone(
                    order.bookingQualification,
                  ),
                }
              : {}),
            serviceProductContext: {
              serviceProductId: decision.serviceProductId,
              serviceProductCode: decision.serviceProductCode,
              policyVersion: decision.policyVersion,
              evaluatedAt: decision.evaluatedAt,
            },
            eligibilityDecision: exclusivityBlocked
              ? "ineligible"
              : decision.decision,
            hardReasonCodes,
            softReasonCodes: [...decision.softReasonCodes],
            missingRequirements: [...decision.missingRequirements],
            locationState: decision.locationState,
          } satisfies DispatchCandidate;
        }),
    );

    if (order.bookingRequirements || order.serviceSelection)
      return evaluatedCandidates.filter(
        (candidate) => candidate.eligibilityDecision === "eligible",
      );

    if (includeIneligible) {
      return evaluatedCandidates;
    }

    const visibleCandidates = evaluatedCandidates.filter(
      (candidate) => candidate.eligibilityDecision !== "ineligible",
    );
    if (visibleCandidates.length > 0) {
      return visibleCandidates;
    }

    // Scarcity fallback: surface decorated ineligible rows so dispatch is not a
    // bare empty list -- EXCEPT candidates that hard-failed a non-bypassable gate
    // (e.g. the airport-permit requirement), which must never be offered for the
    // exact service product even when no eligible supply exists.
    return evaluatedCandidates.filter(
      (candidate) =>
        !candidate.hardReasonCodes.some((code) =>
          NON_BYPASSABLE_HARD_REASON_CODES.has(code),
        ),
    );
  }

  private resolvePickupEtaDestination(order: Pick<OwnedOrderRecord, "pickup">) {
    if (
      Number.isFinite(order.pickup.lat) &&
      Number.isFinite(order.pickup.lng)
    ) {
      return {
        lat: order.pickup.lat as number,
        lng: order.pickup.lng as number,
      };
    }

    return null;
  }

  private assertDriverAcceptMatchingSuppressionClear(
    driverId: string,
    taskId: string,
    order: OwnedOrderRecord,
    executor?: Parameters<
      RegulatoryRegistryService["assertCurrentMatchingSuppressionClear"]
    >[1],
    sourcePlatformFallback?: string | null,
  ): void | Promise<void> {
    const registry = this.regulatoryRegistryService as
      | Partial<RegulatoryRegistryService>
      | undefined;
    if (!registry) {
      return;
    }
    const baseTarget = this.resolveOrderMatchingSuppressionTarget(order);
    const target = {
      ...baseTarget,
      platformCode:
        baseTarget.platformCode ??
        (sourcePlatformFallback?.trim() ? sourcePlatformFallback.trim() : null),
    };
    const mapSuppressionError = (error: unknown): never => {
      if (
        error instanceof ApiRequestError &&
        error.code === "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT"
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "MATCHING_SUPPRESSED",
          "Driver has an active matching suppression and cannot accept this task.",
          {
            driverId,
            taskId,
            disabledReasonCode: "MATCHING_SUPPRESSED",
          },
        );
      }
      throw error;
    };
    const assertFallbackClear = () => {
      if (
        typeof registry.hasActiveMatchingSuppression === "function" &&
        registry.hasActiveMatchingSuppression(driverId, Date.now(), target)
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "MATCHING_SUPPRESSED",
          "Driver has an active matching suppression and cannot accept this task.",
          {
            driverId,
            taskId,
            disabledReasonCode: "MATCHING_SUPPRESSED",
          },
        );
      }
    };
    try {
      if (
        typeof registry.assertCurrentMatchingSuppressionClear === "function"
      ) {
        const result = registry.assertCurrentMatchingSuppressionClear(
          driverId,
          executor,
          target,
        );
        if (
          result &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          return Promise.resolve(result).catch(mapSuppressionError);
        }
        return;
      }
      if (typeof registry.prepareMatchingSuppressions === "function") {
        const prepared = registry.prepareMatchingSuppressions(driverId);
        if (
          prepared &&
          typeof (prepared as PromiseLike<unknown>).then === "function"
        ) {
          return Promise.resolve(prepared).then(assertFallbackClear);
        }
      }
      assertFallbackClear();
    } catch (error) {
      mapSuppressionError(error);
    }
  }

  private resolveOrderMatchingSuppressionTarget(
    order: Pick<OwnedOrderRecord, "orderId" | "serviceBucket"> & {
      orderDomain?: OwnedOrderRecord["orderDomain"] | string | null;
    },
  ): MatchingSuppressionScopeTarget & {
    platformCode: string | null;
    serviceBucket: OwnedOrderRecord["serviceBucket"] | null;
    failClosedOnUnknownScope: true;
  } {
    const forwardedPlatform =
      this.forwarderSourceMap.get(order.orderId)?.trim() || null;
    const normalizedDomain =
      typeof order.orderDomain === "string"
        ? order.orderDomain.trim().toLowerCase()
        : null;
    const platformCode =
      forwardedPlatform ?? (normalizedDomain === "owned" ? "drts" : null);
    const serviceBucket =
      order.serviceBucket === "standard_taxi" ||
      order.serviceBucket === "business_dispatch"
        ? order.serviceBucket
        : null;
    return {
      platformCode,
      serviceBucket,
      failClosedOnUnknownScope: true,
    };
  }

  private findLatestTaskForOrder(orderId: string) {
    return (
      this.driverTasks.find(
        (candidateTask) => candidateTask.orderId === orderId,
      ) ?? null
    );
  }

  private applyServiceAreaCreationPolicy(
    order: OwnedOrderRecord,
    context: SpatialAuditContext,
    requestId?: string,
    options?: {
      reason: OwnedOrderSpatialAuditReason;
      previousSnapshot?: OwnedOrderSpatialAuditSnapshot | null;
      deferAudit?: boolean;
      afterCommit?: Array<() => void>;
    },
  ): void {
    const evaluationAt =
      options?.reason === "booking_update"
        ? new Date().toISOString()
        : undefined;
    const resolution = this.resolveServiceAreaGate(order, evaluationAt);
    if (!resolution) {
      return;
    }

    order.spatialAudit = this.buildSpatialAuditSnapshot(
      order,
      resolution,
      context,
      options?.reason,
      options?.previousSnapshot,
      evaluationAt,
    );
    if (!options?.deferAudit) {
      const audit = () =>
        this.recordSpatialAuditSnapshot(order, context, requestId);
      if (
        options?.afterCommit &&
        resolution.evaluation?.decision !== "not_serviceable"
      ) {
        options.afterCommit.push(audit);
      } else {
        audit();
      }
    }

    const { evaluation, missingItems } = resolution;
    if (missingItems.length > 0) {
      this.addComplianceFlag(order, "service_area_legacy_text_manual_review");
    }
    if (!evaluation) {
      return;
    }
    if (evaluation.decision === "not_serviceable") {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        this.resolveServiceAreaBlockCode(evaluation),
        this.resolveServiceAreaMessage(
          evaluation,
          "This booking is outside the service area or violates a stop policy.",
        ),
        this.serviceAreaErrorDetails(order, evaluation, missingItems),
      );
    }
    if (evaluation.decision === "manual_review") {
      this.addComplianceFlag(order, "service_area_manual_review");
      return;
    }
    if (missingItems.length === 0) {
      this.addComplianceFlag(order, "service_area_serviceable");
    }
  }

  private assertDispatchComplianceGatesClear(order: OwnedOrderRecord): void {
    const gates = this.listComplianceGatesForOrder(order);
    const dispatchBlocking = gates.filter((gate) =>
      gate.impacts.some(
        (impact) => impact.stage === "dispatch" && impact.effect === "blocked",
      ),
    );
    if (dispatchBlocking.length > 0) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "DISPATCH_COMPLIANCE_BLOCKED",
        "Order cannot dispatch until blocking compliance gates are cleared.",
        {
          orderId: order.orderId,
          gateTypes: dispatchBlocking.map((gate) => gate.gateType),
          reasonCodes: dispatchBlocking.flatMap((gate) => gate.evidenceRefs),
          missingItems: dispatchBlocking.flatMap((gate) => gate.missingItems),
        },
      );
    }

    const dispatchReviewRequired = gates.filter((gate) =>
      gate.impacts.some(
        (impact) =>
          impact.stage === "dispatch" && impact.effect === "review_required",
      ),
    );
    if (dispatchReviewRequired.length > 0) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "DISPATCH_REQUIRES_MANUAL_REVIEW",
        "Order requires manual review before dispatch.",
        {
          orderId: order.orderId,
          gateTypes: dispatchReviewRequired.map((gate) => gate.gateType),
          reasonCodes: dispatchReviewRequired.flatMap(
            (gate) => gate.evidenceRefs,
          ),
          missingItems: dispatchReviewRequired.flatMap(
            (gate) => gate.missingItems,
          ),
        },
      );
    }
  }

  private resolveServiceAreaGate(
    order: OwnedOrderRecord,
    evaluationAt?: string,
  ): ServiceAreaGateResolution | null {
    const serviceProductType = this.resolveServiceProductCodeForOrder(order);
    const pickup = this.toServiceAreaPoint(order.pickup);
    const dropoff = this.toServiceAreaPoint(order.dropoff);
    const direction = order.direction;
    if (
      serviceProductType === "credit_card_airport_transfer" &&
      direction !== "pickup" &&
      direction !== "dropoff"
    ) {
      // Persisted legacy records stay readable. Missing declared intent is a
      // non-overridable dispatch block, never an inferred or generic success.
      return {
        serviceProductType,
        pickup,
        dropoff,
        missingItems: ["airport_transfer_direction"],
        evaluation: null,
      };
    }
    if (order.spatialAudit) {
      return this.resolveServiceAreaGateFromSnapshot(order.spatialAudit);
    }
    if (!this.serviceAreaService) return null;
    const missingItems = [
      ...(pickup ? [] : ["pickup_coordinates"]),
      ...(dropoff ? [] : ["dropoff_coordinates"]),
    ];

    if (!serviceProductType) {
      return {
        serviceProductType,
        pickup,
        dropoff,
        missingItems: ["service_product_type", ...missingItems],
        evaluation: null,
      };
    }

    if (!pickup) {
      return {
        serviceProductType,
        pickup,
        dropoff,
        missingItems,
        evaluation: null,
      };
    }

    const evaluation =
      serviceProductType === "credit_card_airport_transfer" &&
      dropoff &&
      (direction === "pickup" || direction === "dropoff")
        ? this.serviceAreaService.evaluateAirportTransferRoute({
            pickup,
            dropoff,
            direction,
            requestedAt: evaluationAt ?? order.createdAt,
          })
        : this.serviceAreaService.evaluate({
            serviceProductType,
            pickup,
            ...(dropoff ? { dropoff } : {}),
            requestedAt: evaluationAt ?? order.createdAt,
          });

    return {
      serviceProductType,
      pickup,
      dropoff,
      missingItems,
      evaluation,
    };
  }

  private resolveServiceAreaGateFromSnapshot(
    snapshot: OwnedOrderSpatialAuditSnapshot,
  ): ServiceAreaGateResolution {
    const pickup =
      snapshot.stops.find((stop) => stop.kind === "pickup")?.location ?? null;
    const dropoff =
      snapshot.stops.find((stop) => stop.kind === "dropoff")?.location ?? null;

    return {
      serviceProductType: snapshot.serviceProductType,
      pickup,
      dropoff,
      missingItems: [...snapshot.missingItems],
      evaluation: snapshot.serviceAreaEvaluation
        ? this.cloneServiceAreaEvaluation(snapshot.serviceAreaEvaluation)
        : null,
    };
  }

  private buildSpatialAuditSnapshot(
    order: OwnedOrderRecord,
    resolution: ServiceAreaGateResolution,
    context: SpatialAuditContext,
    reason: OwnedOrderSpatialAuditReason = "booking_creation",
    previousSnapshot?: OwnedOrderSpatialAuditSnapshot | null,
    evaluationAt?: string,
  ): OwnedOrderSpatialAuditSnapshot {
    const evaluation = resolution.evaluation
      ? this.cloneServiceAreaEvaluation(resolution.evaluation)
      : null;
    const decision = evaluation?.decision ?? "manual_review";
    const previousSnapshots = (previousSnapshot?.previousSnapshots ?? []).map(
      (snapshot) => this.cloneSpatialAuditSnapshot(snapshot),
    );
    if (previousSnapshot) {
      const previous = this.cloneSpatialAuditSnapshot(previousSnapshot);
      delete previous.previousSnapshots;
      previousSnapshots.push(previous);
    }

    return {
      snapshotId: randomUUID(),
      snapshotVersion: 1,
      capturedAt: evaluationAt ?? new Date().toISOString(),
      capturedReason: reason,
      ...(previousSnapshots.length > 0 ? { previousSnapshots } : {}),
      actorId: context.actorId,
      actorType: context.actorType,
      surface: context.surface,
      serviceProductType: resolution.serviceProductType,
      decision,
      stops: [
        this.buildSpatialAuditStopSnapshot("pickup", order.pickup, context),
        this.buildSpatialAuditStopSnapshot("dropoff", order.dropoff, context),
      ],
      serviceAreaEvaluation: evaluation,
      serviceAreaCodes: [...(evaluation?.serviceAreaCodes ?? [])],
      geometryVersionRefs: [...(evaluation?.geometryVersionRefs ?? [])],
      reasonCodes: [...(evaluation?.reasonCodes ?? [])],
      reasonMessages: [...(evaluation?.reasonMessages ?? [])],
      missingItems: [...resolution.missingItems],
      auditEvents: [],
    };
  }

  private buildSpatialAuditStopSnapshot(
    kind: "pickup" | "dropoff",
    address: AddressPayload,
    context: SpatialAuditContext,
  ): OwnedOrderSpatialAuditStopSnapshot {
    const location = this.toServiceAreaPoint(address);
    const missingItems = location ? [] : [`${kind}_coordinates`];

    return {
      kind,
      addressText: address.address,
      location,
      coordinateProvenance: this.buildCoordinateProvenance(address, context),
      provenanceComplete: hasAddressCoordinateProvenance(address),
      missingItems,
    };
  }

  private buildCoordinateProvenance(
    address: AddressPayload,
    context: SpatialAuditContext,
  ): GeoCoordinateProvenance | null {
    if (address.coordinateProvenance) {
      return this.cloneCoordinateProvenance(address.coordinateProvenance);
    }

    const hasTopLevelProvenance = Boolean(
      address.coordinateSource ||
      address.geocodeProvider ||
      address.geocodeConfidence ||
      address.providerCandidateId ||
      address.placeId ||
      address.selectedByActorId ||
      address.selectedAt ||
      address.pinnedByActorId ||
      address.pinnedAt ||
      address.manualOverrideReason,
    );
    if (!hasTopLevelProvenance && hasAddressCoordinates(address)) {
      return null;
    }

    return {
      coordinateSource:
        address.coordinateSource ??
        (hasAddressCoordinates(address) ? "manual_pin" : "legacy_text"),
      geocodeProvider: address.geocodeProvider ?? null,
      geocodeConfidence: address.geocodeConfidence ?? null,
      providerCandidateId: address.providerCandidateId ?? null,
      placeId: address.placeId ?? null,
      coordinateAccuracyM: address.coordinateAccuracyM ?? null,
      selectedByActorId:
        address.selectedByActorId ?? address.pinnedByActorId ?? context.actorId,
      selectedAt: address.selectedAt ?? address.pinnedAt ?? null,
      pinnedByActorId: address.pinnedByActorId ?? null,
      pinnedAt: address.pinnedAt ?? null,
      manualOverrideReason: address.manualOverrideReason ?? null,
      surface: address.surface ?? context.surface,
    };
  }

  private cloneCoordinateProvenance(
    provenance: GeoCoordinateProvenance,
  ): GeoCoordinateProvenance {
    return {
      ...provenance,
    };
  }

  private async recordSpatialAuditSnapshot(
    order: OwnedOrderRecord,
    context: SpatialAuditContext,
    requestId?: string,
  ): Promise<void> {
    if (!order.spatialAudit) {
      return;
    }

    const auditLog = await this.recordAudit(
      {
        actorId: context.actorId,
        actorType: context.actorType,
        tenantId: order.tenantId,
        moduleName: "order",
        actionName:
          order.spatialAudit.capturedReason === "booking_update"
            ? "order.spatial_audit.snapshot_updated"
            : "order.spatial_audit.snapshot_created",
        resourceType: "order",
        resourceId: order.orderId,
        newValuesSummary: {
          snapshotId: order.spatialAudit.snapshotId,
          capturedReason: order.spatialAudit.capturedReason,
          previousSnapshotIds:
            order.spatialAudit.previousSnapshots?.map(
              (snapshot) => snapshot.snapshotId,
            ) ?? [],
          decision: order.spatialAudit.decision,
          surface: order.spatialAudit.surface,
          serviceProductType: order.spatialAudit.serviceProductType,
          serviceAreaCodes: order.spatialAudit.serviceAreaCodes,
          geometryVersionRefs: order.spatialAudit.geometryVersionRefs,
          reasonCodes: order.spatialAudit.reasonCodes,
          missingItems: order.spatialAudit.missingItems,
          provenanceComplete: order.spatialAudit.stops.every(
            (stop) => stop.provenanceComplete,
          ),
        },
      },
      requestId,
    );
    if (!auditLog) {
      return;
    }

    order.spatialAudit.auditEvents = [
      ...order.spatialAudit.auditEvents,
      {
        auditId: auditLog.auditId,
        actionName: auditLog.actionName,
        actorId: auditLog.actorId,
        actorType: auditLog.actorType,
        createdAt: auditLog.createdAt,
      },
    ];
  }

  private buildServiceAreaGate(
    order: OwnedOrderRecord,
  ): ComplianceGateRecord | null {
    const resolution = this.resolveServiceAreaGate(order);
    if (!resolution) {
      return null;
    }

    const { evaluation, missingItems, serviceProductType } = resolution;
    const missingCoordinates = missingItems.length > 0;
    const missingIntent = missingItems.includes("airport_transfer_direction");
    const decision = evaluation?.decision ?? "manual_review";
    const blocked = missingIntent || decision === "not_serviceable";
    const reviewRequired =
      !blocked && (missingCoordinates || decision === "manual_review");
    const state: ComplianceGateState = blocked
      ? "blocked"
      : reviewRequired
        ? "review_required"
        : "clear";
    const reasonCodes =
      evaluation?.reasonCodes.length === 0
        ? []
        : (evaluation?.reasonCodes ?? []);
    const evidenceRefs = [
      ...(evaluation?.geometryVersionRefs ?? []),
      ...reasonCodes,
    ];

    return {
      gateType: "service_area",
      title: "Service-area and stop-policy authority",
      state,
      required: true,
      blocking: blocked,
      evidenceState:
        state === "clear"
          ? "verified"
          : missingCoordinates
            ? "missing"
            : "submitted",
      evidenceRefs,
      missingItems,
      nextAction: missingIntent
        ? "Declare pickup or dropoff on this airport booking before dispatch."
        : state === "clear"
          ? "Pickup and dropoff coordinates are serviceable for the selected service product."
          : blocked
            ? this.resolveServiceAreaMessage(
                evaluation,
                "Booking violates service-area or stop-policy rules and cannot dispatch.",
              )
            : missingCoordinates
              ? "Confirm pickup and dropoff map pins before dispatch, or keep this booking in manual review."
              : this.resolveServiceAreaMessage(
                  evaluation,
                  "Ops must review this stop policy before dispatch.",
                ),
      reviewerLabel: state === "clear" ? null : "ops dispatch / service area",
      overrideAllowed: !missingIntent && state !== "clear",
      overrideActors:
        missingIntent || state === "clear"
          ? []
          : ["ops_user", "platform_admin"],
      impacts: [
        {
          stage: "dispatch",
          effect: blocked
            ? "blocked"
            : reviewRequired
              ? "review_required"
              : "clear",
          reason:
            state === "clear"
              ? `Service-area evaluation is clear for ${serviceProductType ?? "unknown service product"}.`
              : blocked
                ? "Dispatch is blocked by service-area or stop-policy authority."
                : "Dispatch requires manual review before release.",
        },
        {
          stage: "completion",
          effect: "clear",
          reason:
            "Service-area checks are enforced before dispatch and do not block driver completion once released.",
        },
        {
          stage: "settlement",
          effect: state === "clear" ? "clear" : "review_required",
          reason:
            state === "clear"
              ? "Service-area evaluation evidence is available for audit."
              : "Spatial review outcome must be retained for compliance follow-up.",
        },
      ],
    };
  }

  private toServiceAreaPoint(address: AddressPayload): GeoPoint | null {
    if (!hasAddressCoordinates(address)) {
      return null;
    }
    return {
      lat: address.lat as number,
      lng: address.lng as number,
    };
  }

  private addComplianceFlag(order: OwnedOrderRecord, flag: string): void {
    if (!order.complianceFlags.includes(flag)) {
      order.complianceFlags = [...order.complianceFlags, flag];
    }
  }

  private resolveServiceAreaBlockCode(
    evaluation: ServiceAreaEvaluationResult,
  ): string {
    if (evaluation.reasonCodes.includes("PICKUP_NOT_ALLOWED")) {
      return "PICKUP_NOT_ALLOWED";
    }
    if (
      evaluation.reasonCodes.some((reasonCode) =>
        reasonCode.endsWith("_AREA_NOT_SERVICEABLE"),
      )
    ) {
      return "SERVICE_AREA_NOT_SERVICEABLE";
    }
    return evaluation.reasonCodes[0] ?? "SERVICE_AREA_NOT_SERVICEABLE";
  }

  private resolveServiceAreaMessage(
    evaluation: ServiceAreaEvaluationResult | null,
    fallback: string,
  ): string {
    return evaluation?.reasonMessages[0] ?? fallback;
  }

  private serviceAreaErrorDetails(
    order: OwnedOrderRecord,
    evaluation: ServiceAreaEvaluationResult,
    missingItems: string[],
  ) {
    return {
      orderSource: order.orderSource,
      tenantId: order.tenantId,
      serviceProductType: evaluation.serviceProductType,
      decision: evaluation.decision,
      serviceAreaCodes: evaluation.serviceAreaCodes,
      geometryVersionRefs: evaluation.geometryVersionRefs,
      reasonCodes: evaluation.reasonCodes,
      reasonMessages: evaluation.reasonMessages,
      missingItems,
      spatialAuditSnapshotId: order.spatialAudit?.snapshotId ?? null,
    };
  }

  private cloneServiceAreaEvaluation(
    evaluation: ServiceAreaEvaluationResult,
  ): ServiceAreaEvaluationResult {
    return {
      ...evaluation,
      stops: evaluation.stops.map((stop) => ({
        ...stop,
        location: { ...stop.location },
        serviceAreaCodes: [...stop.serviceAreaCodes],
        policyCodes: [...stop.policyCodes],
        geometryVersionRefs: [...stop.geometryVersionRefs],
        reasonCodes: [...stop.reasonCodes],
        reasonMessages: [...stop.reasonMessages],
      })),
      serviceAreaCodes: [...evaluation.serviceAreaCodes],
      geometryVersionRefs: [...evaluation.geometryVersionRefs],
      reasonCodes: [...evaluation.reasonCodes],
      reasonMessages: [...evaluation.reasonMessages],
    };
  }

  private cloneSpatialAuditSnapshot(
    snapshot: OwnedOrderSpatialAuditSnapshot,
  ): OwnedOrderSpatialAuditSnapshot {
    return {
      ...snapshot,
      ...(snapshot.previousSnapshots
        ? {
            previousSnapshots: snapshot.previousSnapshots.map((previous) =>
              this.cloneSpatialAuditSnapshot(previous),
            ),
          }
        : {}),
      stops: snapshot.stops.map((stop) => ({
        ...stop,
        location: stop.location ? { ...stop.location } : null,
        coordinateProvenance: stop.coordinateProvenance
          ? this.cloneCoordinateProvenance(stop.coordinateProvenance)
          : null,
        missingItems: [...stop.missingItems],
      })),
      serviceAreaEvaluation: snapshot.serviceAreaEvaluation
        ? this.cloneServiceAreaEvaluation(snapshot.serviceAreaEvaluation)
        : null,
      serviceAreaCodes: [...snapshot.serviceAreaCodes],
      geometryVersionRefs: [...snapshot.geometryVersionRefs],
      reasonCodes: [...snapshot.reasonCodes],
      reasonMessages: [...snapshot.reasonMessages],
      missingItems: [...snapshot.missingItems],
      auditEvents: snapshot.auditEvents.map((event) => ({ ...event })),
    };
  }

  private resolveBookingSpatialAuditContext(
    order: OwnedOrderRecord,
    identity?: BootstrapRequestIdentity | null,
  ): SpatialAuditContext {
    const isPartnerBooking = Boolean(order.partnerId || order.partnerEntrySlug);
    return {
      actorId: identity?.actorId ?? null,
      actorType: identity
        ? this.coerceAuditActorType(identity.actorType)
        : isPartnerBooking
          ? "partner_api_key"
          : "tenant_admin",
      surface: isPartnerBooking ? "partner_booking" : "tenant_console",
    };
  }

  private coerceAuditActorType(
    actorType: BootstrapRequestIdentity["actorType"] | null | undefined,
  ): AuditLogRecord["actorType"] {
    switch (actorType) {
      case "platform_admin":
      case "tenant_admin":
      case "ops_user":
      case "partner_api_key":
      case "referral_passenger":
        return actorType;
      default:
        return "system";
    }
  }

  private listComplianceGatesForOrder(
    order: OwnedOrderRecord,
    task = this.findLatestTaskForOrder(order.orderId),
  ): ComplianceGateRecord[] {
    const gates: ComplianceGateRecord[] = [];
    const serviceAreaGate = this.buildServiceAreaGate(order);
    if (serviceAreaGate) {
      gates.push(serviceAreaGate);
    }

    const addressCaptureGate = this.buildAddressCaptureGate(order);
    if (addressCaptureGate) {
      gates.push(addressCaptureGate);
    }

    const recordingGate = this.buildRecordingGate(order);
    if (recordingGate) {
      gates.push(recordingGate);
    }

    const proofGate = this.buildProofGate(order, task);
    if (proofGate) {
      gates.push(proofGate);
    }

    const eligibilityGate = this.buildEligibilityGate(order);
    if (eligibilityGate) {
      gates.push(eligibilityGate);
    }

    return gates;
  }

  private buildAddressCaptureGate(
    order: OwnedOrderRecord,
  ): ComplianceGateRecord | null {
    const fallbackReview = order.mapFallbackReview;
    if (!fallbackReview?.reasonCode?.trim()) {
      return null;
    }

    return {
      gateType: "address_capture",
      title: "Address capture fallback review",
      state: "review_required",
      required: true,
      blocking: false,
      evidenceState: "submitted",
      evidenceRefs: [
        fallbackReview.reasonCode,
        ...(fallbackReview.providerReasonCode
          ? [fallbackReview.providerReasonCode]
          : []),
      ],
      missingItems: [],
      nextAction:
        "Dispatch requires manual review because address capture continued while the map provider was unavailable or degraded.",
      reviewerLabel: "callcenter / dispatch mapping",
      overrideAllowed: true,
      overrideActors: ["ops_user", "platform_admin"],
      impacts: [
        {
          stage: "dispatch",
          effect: "review_required",
          reason:
            "Dispatch stays in manual review until an operator confirms the fallback map capture.",
        },
        {
          stage: "completion",
          effect: "clear",
          reason:
            "Address capture fallback does not block completion after dispatch is explicitly released.",
        },
        {
          stage: "settlement",
          effect: "review_required",
          reason:
            "Audit should retain why dispatch proceeded from a degraded map-capture path.",
        },
      ],
    };
  }

  private buildRecordingGate(
    order: OwnedOrderRecord,
  ): ComplianceGateRecord | null {
    if (order.orderSource !== "phone" && !order.callId) {
      return null;
    }

    const hasRecording = Boolean(order.recordingId);
    const recordingMissing =
      order.complianceFlags?.includes("recording_missing") ?? false;
    const state: ComplianceGateState = hasRecording ? "clear" : "blocked";
    return {
      gateType: "recording",
      title: "Call recording linkage",
      state,
      required: true,
      blocking: !hasRecording,
      evidenceState: hasRecording ? "verified" : "missing",
      evidenceRefs: order.recordingId ? [order.recordingId] : [],
      missingItems: hasRecording ? [] : ["recording_id"],
      nextAction: hasRecording
        ? "Recording has been bound to the phone order."
        : recordingMissing
          ? "Call ended without a linked recording. Investigate and attach the callback before dispatching this order."
          : "Attach the call recording callback before dispatching this order.",
      reviewerLabel: "callcenter / ops compliance",
      overrideAllowed: false,
      overrideActors: [],
      impacts: [
        {
          stage: "dispatch",
          effect: hasRecording ? "clear" : "blocked",
          reason: hasRecording
            ? "Dispatch may proceed because recording linkage is present."
            : "Phone orders stay blocked from dispatch until recording linkage is attached.",
        },
        {
          stage: "completion",
          effect: "clear",
          reason:
            "Recording linkage does not block driver completion once dispatch starts.",
        },
        {
          stage: "settlement",
          effect: hasRecording ? "clear" : "review_required",
          reason: hasRecording
            ? "Recording evidence is available for audit and revenue review."
            : "Audit and finance exports will require manual follow-up while recording linkage is missing.",
        },
      ],
    };
  }

  private buildProofGate(
    order: OwnedOrderRecord,
    task: DriverTaskRecord | null,
  ): ComplianceGateRecord | null {
    const proofRequirements = order.proofRequirements ?? {
      minPhotoCount: 0,
      signoffRequired: false,
      expenseProofRequired: false,
    };
    const { minPhotoCount, signoffRequired, expenseProofRequired } =
      proofRequirements;
    const required =
      minPhotoCount > 0 || signoffRequired || expenseProofRequired;
    const hasProof = this.hasCompletionProofEvidence(task?.proof);

    if (!required && !hasProof && order.status !== "proof_pending") {
      return null;
    }

    const missingItems: string[] = [];
    if ((task?.proof?.photos?.length ?? 0) < minPhotoCount) {
      missingItems.push(`photos>=${minPhotoCount}`);
    }
    if (signoffRequired && !task?.proof?.signatureId) {
      missingItems.push("signature");
    }
    if (expenseProofRequired && !task?.proof?.expenseItems?.length) {
      missingItems.push("expense_items");
    }

    const state: ComplianceGateState =
      missingItems.length === 0
        ? "clear"
        : order.status === "proof_pending" || task?.status === "proof_pending"
          ? "blocked"
          : "pending";

    return {
      gateType: "proof",
      title: "Completion proof bundle",
      state,
      required,
      blocking: state === "blocked",
      evidenceState:
        missingItems.length === 0
          ? "verified"
          : hasProof
            ? "submitted"
            : "missing",
      evidenceRefs: [
        ...(task?.proof?.photos?.length
          ? [`photos:${task.proof.photos.length}`]
          : []),
        ...(task?.proof?.signatureId ? [task.proof.signatureId] : []),
        ...(task?.proof?.expenseItems?.length
          ? [`expense_items:${task.proof.expenseItems.length}`]
          : []),
      ],
      missingItems,
      nextAction:
        missingItems.length === 0
          ? "Required completion proof has been captured."
          : "Driver must submit the required proof bundle before trip completion and settlement closeout.",
      reviewerLabel: "ops dispatch / finance review",
      overrideAllowed: false,
      overrideActors: [],
      impacts: [
        {
          stage: "dispatch",
          effect: "clear",
          reason: "Proof requirements do not block dispatch assignment.",
        },
        {
          stage: "completion",
          effect: missingItems.length === 0 ? "clear" : "blocked",
          reason:
            missingItems.length === 0
              ? "Completion may proceed because proof requirements are satisfied."
              : "Trip completion stays blocked until the required proof bundle is submitted.",
        },
        {
          stage: "settlement",
          effect: missingItems.length === 0 ? "clear" : "review_required",
          reason:
            missingItems.length === 0
              ? "Proof evidence is ready for downstream settlement and audit."
              : "Settlement review requires proof completion or manual finance follow-up.",
        },
      ],
    };
  }

  private hasCompletionProofEvidence(
    proof: CompletionProofBundle | null | undefined,
  ): boolean {
    return Boolean(
      proof?.photos.length || proof?.signatureId || proof?.expenseItems?.length,
    );
  }

  private buildDriverTaskProofPendingError(
    order: OwnedOrderRecord,
    proof: CompletionProofBundle,
  ): ApiRequestError | null {
    if (proof.photos.length < order.proofRequirements.minPhotoCount) {
      return new ApiRequestError(
        HttpStatus.CONFLICT,
        "MIN_PHOTO_COUNT_NOT_MET",
        "Completion proof does not satisfy minimum photo count.",
        {
          minPhotoCount: order.proofRequirements.minPhotoCount,
        },
      );
    }

    if (order.proofRequirements.signoffRequired && !proof.signatureId) {
      return new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PROOF_REQUIRED",
        "Signoff proof is required before completion.",
        {
          requirement: "signature",
        },
      );
    }

    if (
      order.proofRequirements.expenseProofRequired &&
      (proof.expenseItems?.length ?? 0) === 0
    ) {
      return new ApiRequestError(
        HttpStatus.CONFLICT,
        "EXPENSE_PROOF_REQUIRED",
        "Expense proof is required before completion.",
        {
          requirement: "expense_items",
        },
      );
    }

    return null;
  }

  private async markDriverTaskProofPending(
    task: DriverTaskRecord,
    assignment: DispatchAssignmentRecord,
    order: OwnedOrderRecord,
    proof: CompletionProofBundle,
    command: DriverCompleteTaskCommand,
    requestId?: string,
  ): Promise<void> {
    const now = new Date().toISOString();

    task.status = "proof_pending";
    task.actualDistanceKm = command.actualDistanceKm;
    task.actualDurationSec = command.actualDurationSec;
    task.proof = this.hasCompletionProofEvidence(proof) ? proof : null;
    order.status = "proof_pending";
    order.updatedAt = now;
    assignment.updatedAt = now;

    const traceLog = this.appendTrace(order.orderId, "driver.proof_pending", {
      taskId: task.taskId,
      assignmentId: assignment.assignmentId,
      missingItems: this.describeMissingCompletionProof(order, proof),
      requestId: requestId ?? null,
    });
    await this.persistChangesRequired(
      {
        orders: [order],
        dispatchAssignments: [assignment],
        driverTasks: [task],
        dispatchTraceLogs: [traceLog],
      },
      "driver_task_proof_pending",
    );
    await this.ownedMobilityTaskEventsService.publishTaskUpdated(
      task,
      order,
      requestId,
    );
    await this.publishLatestDispatchJobUpdate(order.orderId, requestId);
  }

  private describeMissingCompletionProof(
    order: OwnedOrderRecord,
    proof: CompletionProofBundle,
  ): string[] {
    const missingItems: string[] = [];
    if (proof.photos.length < order.proofRequirements.minPhotoCount) {
      missingItems.push(`photos>=${order.proofRequirements.minPhotoCount}`);
    }
    if (order.proofRequirements.signoffRequired && !proof.signatureId) {
      missingItems.push("signature");
    }
    if (
      order.proofRequirements.expenseProofRequired &&
      (proof.expenseItems?.length ?? 0) === 0
    ) {
      missingItems.push("expense_items");
    }
    return missingItems;
  }

  private buildEligibilityGate(
    order: OwnedOrderRecord,
  ): ComplianceGateRecord | null {
    const verification = this.resolveEligibilityVerification(order);
    if (!order.partnerEntrySlug && !verification) {
      return null;
    }

    const required =
      Boolean(order.partnerEntrySlug) &&
      this.resolvePartnerEligibilityRequired(order.partnerEntrySlug ?? "");
    const hasVerification = Boolean(order.eligibilityVerificationId);
    const verificationExpired = Boolean(
      verification?.expiresAt &&
      Number.isFinite(Date.parse(verification.expiresAt)) &&
      Date.parse(verification.expiresAt) < Date.now(),
    );
    const isEligible =
      verification?.verificationStatus === "eligible" && !verificationExpired;
    const isManualReview = verification?.verificationStatus === "manual_review";

    const state: ComplianceGateState = !required
      ? "clear"
      : isEligible
        ? "clear"
        : isManualReview
          ? "review_required"
          : "blocked";

    return {
      gateType: "eligibility",
      title: "Partner eligibility verification",
      state,
      required,
      blocking: state === "blocked",
      evidenceState: !required
        ? "not_required"
        : hasVerification
          ? isEligible
            ? "verified"
            : "submitted"
          : "missing",
      evidenceRefs: order.eligibilityVerificationId
        ? [order.eligibilityVerificationId]
        : [],
      missingItems:
        !required || hasVerification ? [] : ["eligibility_verification"],
      nextAction: !required
        ? "This channel does not require partner eligibility verification."
        : isEligible
          ? "Eligibility verification is approved and within TTL."
          : isManualReview
            ? "Ops must complete the manual eligibility fallback review before release."
            : hasVerification
              ? verificationExpired
                ? "Re-run partner eligibility because the current verification expired."
                : "Resolve the partner eligibility failure before dispatch or settlement."
              : "Run partner eligibility verification before the booking can proceed.",
      reviewerLabel: "partner ops reviewer",
      overrideAllowed: true,
      overrideActors: ["ops_user", "platform_admin"],
      impacts: [
        {
          stage: "dispatch",
          effect:
            !required || isEligible
              ? "clear"
              : isManualReview
                ? "review_required"
                : "blocked",
          reason:
            !required || isEligible
              ? "Dispatch eligibility is satisfied for this booking channel."
              : "Dispatch remains gated on partner eligibility approval or manual review.",
        },
        {
          stage: "completion",
          effect: "clear",
          reason:
            "Eligibility is decided before dispatch and does not change driver completion steps.",
        },
        {
          stage: "settlement",
          effect:
            !required || isEligible
              ? "clear"
              : isManualReview
                ? "review_required"
                : "blocked",
          reason:
            !required || isEligible
              ? "Eligibility evidence is present for benefit reconciliation."
              : "Benefit settlement cannot close until eligibility review is resolved.",
        },
      ],
    };
  }

  private resolvePartnerEligibilityRequired(partnerEntrySlug: string) {
    if (!this.tenantPartnerService) {
      return true;
    }

    try {
      return (
        this.tenantPartnerService.getPartnerEntry(partnerEntrySlug)
          .eligibilityMode !== "none"
      );
    } catch {
      return true;
    }
  }

  private resolveEligibilityVerification(order: OwnedOrderRecord) {
    if (!this.tenantPartnerService || !order.eligibilityVerificationId) {
      return null;
    }

    try {
      return this.tenantPartnerService.getPartnerEligibilityVerification(
        order.eligibilityVerificationId,
      );
    } catch {
      return null;
    }
  }

  private normalizeNullableText(value: string | null | undefined) {
    const normalized = value?.trim();
    return normalized ? normalized : null;
  }

  private resolveTenantBookingCostCenter(
    tenantId: string,
    rawCode: string | null | undefined,
    directory?: TenantMasterDirectoryContext,
  ): string | null {
    // Partial test mocks of TenantPartnerService may omit the validator; fall
    // through to text normalization when it is absent so unrelated tests do
    // not have to stub it. Production wiring always exposes the method.
    if (
      this.tenantPartnerService &&
      typeof this.tenantPartnerService.validateBookingCostCenter === "function"
    ) {
      return this.tenantPartnerService.validateBookingCostCenter(
        tenantId,
        rawCode,
        directory,
      ).value;
    }
    return this.normalizeNullableText(rawCode);
  }

  private resolveTenantPassengerProfile(
    tenantId: string,
    passengerId: string | null,
    fallback: PassengerProfile,
    directory?: TenantMasterDirectoryContext,
  ): PassengerProfile {
    const normalizedPassengerId = this.normalizeNullableText(passengerId);
    if (!normalizedPassengerId) {
      this.assertNonBlank(fallback.name, "passenger.name");
      this.assertNonBlank(fallback.phone, "passenger.phone");
      return {
        ...fallback,
        passengerId: null,
      };
    }

    if (!this.tenantPartnerService) {
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "TENANT_MASTER_DATA_UNAVAILABLE",
        "Tenant passenger master data is unavailable for this booking flow.",
        {
          tenantId,
          passengerId: normalizedPassengerId,
        },
      );
    }

    const masterPassenger = this.tenantPartnerService.getPassengerMasterRecord(
      tenantId,
      normalizedPassengerId,
      directory,
    );
    const phone =
      this.normalizeNullableText(masterPassenger.mobile) ??
      this.normalizeNullableText(fallback.phone);
    if (!phone) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PASSENGER_CONTACT_REQUIRED",
        "Passenger master data must include a phone number or the booking payload must provide one.",
        {
          tenantId,
          passengerId: normalizedPassengerId,
        },
      );
    }

    return {
      passengerId: masterPassenger.passengerId,
      name: masterPassenger.fullName,
      phone,
      roles: [...(masterPassenger.roles ?? [])],
    };
  }

  private resolveTenantAddressPayload(
    tenantId: string,
    addressId: string | null,
    fallback: AddressPayload,
    fieldName: "pickup" | "dropoff",
    directory?: TenantMasterDirectoryContext,
  ): AddressPayload {
    const normalizedAddressId = this.normalizeNullableText(addressId);
    if (!normalizedAddressId) {
      this.assertAddress(fallback.address, `${fieldName}.address`);
      return { ...fallback, addressId: null };
    }

    if (!this.tenantPartnerService) {
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "TENANT_MASTER_DATA_UNAVAILABLE",
        "Tenant address master data is unavailable for this booking flow.",
        {
          tenantId,
          addressId: normalizedAddressId,
          fieldName,
        },
      );
    }

    const masterAddress = this.tenantPartnerService.getAddressMasterRecord(
      tenantId,
      normalizedAddressId,
      directory,
    );
    this.assertAddress(masterAddress.addressText, `${fieldName}.address`);
    return {
      addressId: masterAddress.addressId,
      addressName: masterAddress.addressName,
      address: masterAddress.addressText,
      normalizedAddress: masterAddress.normalizedAddressText ?? null,
      maskedAddress: masterAddress.maskedAddressText ?? null,
      sensitive: masterAddress.sensitiveFlag ?? false,
      lat: masterAddress.lat,
      lng: masterAddress.lng,
    };
  }

  private resolvePartnerBookingContext(
    command: CreateTenantBookingCommand,
    tenantId: string,
    identity?: BootstrapRequestIdentity | null,
  ): PartnerBookingContext | null {
    const entrySlug = this.normalizeNullableText(command.partnerEntrySlug);
    const eligibilityVerificationId = this.normalizeNullableText(
      command.eligibilityVerificationId,
    );

    if (!entrySlug && !eligibilityVerificationId) {
      return null;
    }

    if (!this.tenantPartnerService) {
      throw new ApiRequestError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "PARTNER_ENTRY_UNAVAILABLE",
        "Partner entry services are unavailable for this booking flow.",
        {
          tenantId,
        },
      );
    }

    const verification = eligibilityVerificationId
      ? this.tenantPartnerService.getPartnerEligibilityVerification(
          eligibilityVerificationId,
        )
      : null;
    const entry = this.tenantPartnerService.getPartnerEntry(
      entrySlug ?? verification?.partnerEntrySlug ?? "",
    );

    this.assertPartnerEntryIdentity(identity, entry);

    if (entry.tenantId !== tenantId) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PARTNER_ENTRY_TENANT_MISMATCH",
        "Partner entry does not belong to the current tenant.",
        {
          tenantId,
          entrySlug: entry.entrySlug,
        },
      );
    }

    if (entry.businessDispatchSubtype !== command.businessDispatchSubtype) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PARTNER_ENTRY_SUBTYPE_MISMATCH",
        "Partner entry requires a different business dispatch subtype.",
        {
          entrySlug: entry.entrySlug,
          expectedBusinessDispatchSubtype: entry.businessDispatchSubtype,
          actualBusinessDispatchSubtype: command.businessDispatchSubtype,
        },
      );
    }

    if (verification) {
      if (
        verification.partnerEntrySlug !== entry.entrySlug ||
        verification.tenantId !== tenantId ||
        verification.partnerId !== entry.partnerId ||
        verification.partnerProgramId !== entry.programId
      ) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "ELIGIBILITY_VERIFICATION_MISMATCH",
          "Eligibility verification does not match the partner entry or tenant context.",
          {
            eligibilityVerificationId: verification.eligibilityVerificationId,
            entrySlug: entry.entrySlug,
            tenantId,
          },
        );
      }
    }

    if (entry.eligibilityMode !== "none") {
      if (!verification) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "ELIGIBILITY_VERIFICATION_REQUIRED",
          "This partner entry requires a prior eligibility verification.",
          {
            entrySlug: entry.entrySlug,
            eligibilityMode: entry.eligibilityMode,
          },
        );
      }

      if (verification.verificationStatus !== "eligible") {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "ELIGIBILITY_NOT_APPROVED",
          "Partner eligibility verification is not eligible for booking.",
          {
            eligibilityVerificationId: verification.eligibilityVerificationId,
            verificationStatus: verification.verificationStatus,
          },
        );
      }

      if (
        verification.expiresAt &&
        Number.isFinite(Date.parse(verification.expiresAt)) &&
        Date.parse(verification.expiresAt) < Date.now()
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "ELIGIBILITY_VERIFICATION_EXPIRED",
          "Partner eligibility verification has expired.",
          {
            eligibilityVerificationId: verification.eligibilityVerificationId,
            expiresAt: verification.expiresAt,
          },
        );
      }
    }

    return {
      partnerId: entry.partnerId,
      partnerProgramId: entry.programId,
      partnerEntrySlug: entry.entrySlug,
      eligibilityMode: entry.eligibilityMode,
      eligibilityVerificationId:
        verification?.eligibilityVerificationId ?? null,
      issuerAuthorizationRef: verification?.issuerAuthorizationRef ?? null,
      benefitReference: verification?.benefitReference ?? null,
    };
  }

  private assertPartnerEntryIdentity(
    identity: BootstrapRequestIdentity | null | undefined,
    entry: PartnerChannelEntryRecord,
  ) {
    if (!identity || identity.realm !== "partner") {
      return;
    }

    const mismatch =
      identity.actorType === "referral_passenger"
        ? identity.tenantId !== entry.tenantId ||
          identity.partnerId !== entry.partnerId ||
          identity.partnerProgramId !== entry.programId ||
          identity.partnerEntrySlug !== entry.entrySlug
        : identity.actorType !== "partner_api_key" ||
          (identity.tenantId !== null &&
            identity.tenantId !== undefined &&
            identity.tenantId !== entry.tenantId) ||
          (identity.partnerId !== null &&
            identity.partnerId !== undefined &&
            identity.partnerId !== entry.partnerId) ||
          (identity.partnerProgramId !== null &&
            identity.partnerProgramId !== undefined &&
            identity.partnerProgramId !== entry.programId) ||
          (identity.partnerEntrySlug !== null &&
            identity.partnerEntrySlug !== undefined &&
            identity.partnerEntrySlug !== entry.entrySlug);

    if (mismatch) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PARTNER_SCOPE_MISMATCH",
        "Authenticated partner identity cannot book through another partner entry.",
        {
          entrySlug: entry.entrySlug,
          tenantId: entry.tenantId,
        },
      );
    }
  }

  private normalizeReferralRatingTags(value: string[] | undefined) {
    if (value === undefined) {
      return [];
    }
    if (!Array.isArray(value) || value.length > 10) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "PASSENGER_RATING_TAGS_INVALID",
        "tags must contain at most 10 values.",
      );
    }
    return [
      ...new Set(
        value.map((item) => item?.trim()).filter((item) => item.length > 0),
      ),
    ].sort();
  }

  private assertIdempotentReferralRating(
    existing: {
      orderId: string;
      score: 1 | 2 | 3 | 4 | 5;
      comment?: string;
      tags: string[];
      submittedAt: string;
    },
    score: 1 | 2 | 3 | 4 | 5,
    tags: string[],
    comment: string | null,
  ) {
    if (
      existing.score !== score ||
      (existing.comment ?? null) !== comment ||
      JSON.stringify([...existing.tags].sort()) !== JSON.stringify(tags)
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "PASSENGER_RATING_ALREADY_SUBMITTED",
        "A different rating has already been submitted for this trip.",
        { orderId: existing.orderId },
      );
    }
  }

  private getReferralLifecycle(order: OwnedOrderRecord) {
    return order.referralPassengerLifecycle ?? null;
  }

  private updateReferralLifecycle(
    order: OwnedOrderRecord,
    patch: NonNullable<OwnedOrderRecord["referralPassengerLifecycle"]>,
  ) {
    const nextOrder: OwnedOrderRecord = {
      ...order,
      ...(order.bookingQualification
        ? { bookingQualification: structuredClone(order.bookingQualification) }
        : {}),
      referralPassengerLifecycle: {
        ...(this.getReferralLifecycle(order) ?? {}),
        ...patch,
      },
      updatedAt: new Date().toISOString(),
    };

    this.orders = this.orders.map((candidate) =>
      candidate.orderId === order.orderId ? nextOrder : candidate,
    );

    return nextOrder;
  }

  async getOrderAsync(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ) {
    const order = this.requireOrder(orderId);
    await this.assertPartnerOrderIdentityAsync(identity, order);
    return this.cloneOrder(order);
  }

  private async assertPartnerOrderIdentityAsync(
    identity: BootstrapRequestIdentity | null | undefined,
    order: OwnedOrderRecord,
  ) {
    if (!identity || identity.realm !== "partner") {
      return;
    }

    const passengerId = identity.drtsPassengerId ?? identity.actorId;

    let mismatch =
      (identity.actorType !== "partner_api_key" &&
        identity.actorType !== "referral_passenger") ||
      !order.partnerEntrySlug ||
      (identity.partnerId || null) !== (order.partnerId || null) ||
      (identity.partnerProgramId || null) !==
        (order.partnerProgramId || null) ||
      identity.partnerEntrySlug !== order.partnerEntrySlug ||
      (identity.actorType === "referral_passenger" &&
        passengerId &&
        order.passenger?.passengerId &&
        identity.actorType === "referral_passenger" &&
        order.passenger?.passengerId !== passengerId);

    if (!mismatch) {
      if (order.tenantId === null && this.tenantPartnerService) {
        const route =
          await this.partnerNotificationNavigationRepository?.findByOrderId(
            order.orderId,
          );
        if (
          !route ||
          route.tenantId !== identity.tenantId ||
          route.partnerId !== (identity.partnerId || null)
        ) {
          mismatch = true;
        }
      } else if (identity.tenantId && identity.tenantId !== order.tenantId) {
        mismatch = true;
      }
    }

    if (mismatch) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PARTNER_SCOPE_MISMATCH",
        "Partner API key or referral passenger cannot access resources of another entry, tenant, or passenger.",
      );
    }
  }

  /**
   * PARTNER-BOOKING-CANCEL-20261209 (R4): assertPartnerOrderIdentityAsync only
   * compares the passenger subject when *both* the identity and the order
   * carry a passengerId, so an order with no recorded owner (every order
   * created before the create-time stamp above, or by any other path that
   * never set passenger.passengerId) passes that check for any
   * referral_passenger sharing the same entry/program/tenant -- letting one
   * passenger cancel another passenger's booking. Cancel is destructive, so
   * an owner-less order fails closed here instead of trusting partner/entry
   * scope alone; a partner_api_key identity (the partner's own backend
   * credential, not a single end-user) is unaffected.
   */
  private assertPartnerCancelOwnership(
    identity: BootstrapRequestIdentity | null | undefined,
    order: OwnedOrderRecord,
  ) {
    if (
      !identity ||
      identity.realm !== "partner" ||
      identity.actorType !== "referral_passenger"
    ) {
      return;
    }
    const passengerId = identity.drtsPassengerId ?? identity.actorId;
    if (!passengerId || order.passenger?.passengerId !== passengerId) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PARTNER_SCOPE_MISMATCH",
        "Partner API key or referral passenger cannot access resources of another entry, tenant, or passenger.",
      );
    }
  }

  private assertPartnerOrderIdentity(
    identity: BootstrapRequestIdentity | null | undefined,
    order: OwnedOrderRecord,
  ) {
    if (!identity || identity.realm !== "partner") {
      return;
    }

    const passengerId = identity.drtsPassengerId ?? identity.actorId;

    const mismatch =
      (identity.actorType !== "partner_api_key" &&
        identity.actorType !== "referral_passenger") ||
      !order.partnerEntrySlug ||
      (identity.tenantId && identity.tenantId !== order.tenantId) ||
      (identity.partnerId || null) !== (order.partnerId || null) ||
      (identity.partnerProgramId || null) !==
        (order.partnerProgramId || null) ||
      identity.partnerEntrySlug !== order.partnerEntrySlug ||
      (identity.actorType === "referral_passenger" &&
        passengerId &&
        order.passenger?.passengerId &&
        passengerId !== order.passenger.passengerId);

    if (mismatch) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PARTNER_SCOPE_MISMATCH",
        "Authenticated partner identity cannot access another partner/passenger booking.",
        {
          orderId: order.orderId,
          tenantId: order.tenantId,
        },
      );
    }
  }

  private async referralAuthority(
    identity: BootstrapRequestIdentity | null | undefined,
    entrySlug?: string,
  ) {
    if (
      !identity ||
      identity.realm !== "partner" ||
      identity.actorType !== "referral_passenger"
    )
      throw new ApiRequestError(
        403,
        "REFERRAL_PASSENGER_IDENTITY_REQUIRED",
        "An active referral passenger is required.",
      );
    if (
      !this.tenantPartnerService ||
      !this.ownedMobilityRepository?.isEnabled()
    )
      throw new ApiRequestError(
        503,
        "PARTNER_ENTRY_UNAVAILABLE",
        "Referral authority/storage is unavailable.",
      );
    const slug = entrySlug ?? identity.partnerEntrySlug;
    if (!slug || slug !== identity.partnerEntrySlug || !identity.tenantId)
      throw new ApiRequestError(
        403,
        "PARTNER_SCOPE_MISMATCH",
        "Referral entry does not match the current session.",
      );
    const entry =
      typeof this.tenantPartnerService.resolvePartnerEntry === "function"
        ? await this.tenantPartnerService.resolvePartnerEntry(slug)
        : await this.tenantPartnerService.getPartnerEntry(slug);
    if (
      entry.status !== "active" ||
      !entry.activeFlag ||
      entry.revokedAt ||
      entry.partnerType !== "referral_channel" ||
      entry.businessDispatchSubtype !== "enterprise_dispatch" ||
      entry.tenantId !== identity.tenantId ||
      entry.partnerId !== identity.partnerId ||
      entry.programId !== identity.partnerProgramId
    )
      throw new ApiRequestError(
        403,
        "PARTNER_SCOPE_MISMATCH",
        "Current referral entry authority has changed.",
      );
    const passengerId = identity.drtsPassengerId ?? identity.actorId;
    if (!passengerId?.trim() || !identity.scopes?.includes("partner:book"))
      throw new ApiRequestError(
        403,
        "REFERRAL_PASSENGER_IDENTITY_REQUIRED",
        "Referral booking scope is required.",
      );
    const link =
      await this.partnerUserIdentityLinkRepository?.findByDrtsPassengerId(
        slug,
        passengerId,
      );
    if (!link || link.status !== "active")
      throw new ApiRequestError(
        403,
        "REFERRAL_HANDOFF_REVOKED",
        "The referral identity link is no longer active.",
      );
    const consent =
      await this.tenantPartnerService.getLatestReferralEmbedConsent(
        slug,
        passengerId,
      );
    if (!consent)
      throw new ApiRequestError(
        403,
        "REFERRAL_CONSENT_REQUIRED",
        "Current referral consent is required.",
      );
    return {
      entry,
      owner: {
        tenantId: entry.tenantId,
        partnerId: entry.partnerId,
        partnerProgramId: entry.programId,
        entrySlug: slug,
        drtsPassengerId: passengerId,
      },
    };
  }

  private referralInput(
    command:
      | ReferralPassengerQuoteCommand
      | CreateReferralPassengerBookingCommand,
    create: boolean,
  ) {
    const invalid = (): never => {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Invalid referral quote or booking intent.",
      );
    };
    const fields = [
      "entrySlug",
      "pickupAddress",
      "dropoffAddress",
      "scheduledAt",
      "vehicleType",
      ...(create
        ? [
            "quoteId",
            "passengerName",
            "passengerPhone",
            "partnerUserRef",
            "idempotencyKey",
            "feeDisclosureVersion",
            "feeConfirmed",
          ]
        : []),
    ];
    if (!command || typeof command !== "object" || Array.isArray(command))
      invalid();
    if ("quotedFare" in command || "quotedFareRuleVersion" in command)
      throw new ApiRequestError(
        403,
        "PRICING_AUTHORITY_FORBIDDEN",
        "A referral caller cannot supply a price.",
      );
    if (Object.keys(command).some((k) => !fields.includes(k))) invalid();
    const text = (v: unknown, required = false, max = 500) => {
      if (v === undefined || v === null) {
        if (required) invalid();
        return "";
      }
      if (typeof v !== "string" || v.length > max) invalid();
      const result = (v as string).trim().replace(/\s+/g, " ");
      if (required && !result) invalid();
      return result;
    };
    const rawTime = text(command.scheduledAt);
    let requestedScheduledAt: string | null = null;
    if (rawTime && rawTime !== "現在出發") {
      const date =
        /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
          rawTime,
        );
      if (!date || !Number.isFinite(Date.parse(rawTime))) invalid();
      const calendar = new Date(
        Date.UTC(Number(date![1]), Number(date![2]) - 1, Number(date![3])),
      );
      if (
        calendar.getUTCFullYear() !== Number(date![1]) ||
        calendar.getUTCMonth() + 1 !== Number(date![2]) ||
        calendar.getUTCDate() !== Number(date![3])
      )
        invalid();
      requestedScheduledAt = new Date(rawTime).toISOString();
    }
    const c = command as CreateReferralPassengerBookingCommand;
    if (create) {
      text(c.idempotencyKey, false, 255);
      if (c.feeConfirmed !== undefined && typeof c.feeConfirmed !== "boolean")
        invalid();
      if (c.feeDisclosureVersion !== undefined)
        text(c.feeDisclosureVersion, true, 100);
    }
    return {
      ...(create && c.feeDisclosureVersion !== undefined
        ? { feeDisclosureVersion: text(c.feeDisclosureVersion, true, 100) }
        : {}),
      ...(create && c.feeConfirmed !== undefined
        ? { feeConfirmed: c.feeConfirmed }
        : {}),
      entrySlug: text(command.entrySlug, true, 150),
      quoteId: create ? text(c.quoteId, true, 100) : "",
      pickupAddress: text(command.pickupAddress, true),
      dropoffAddress: text(command.dropoffAddress, true),
      timingMode: requestedScheduledAt
        ? ("scheduled" as const)
        : ("immediate" as const),
      requestedScheduledAt,
      vehicleType: text(command.vehicleType, false, 50) || null,
      passengerName: text(c.passengerName, false, 100),
      passengerPhone: text(c.passengerPhone, false, 40).replace(/[^\d+]/g, ""),
      partnerUserRef: text(c.partnerUserRef, false, 200) || null,
    };
  }

  private assertReferralQuoteOwner(
    quote: ReferralPassengerFareQuoteRecord,
    owner: Pick<
      ReferralPassengerFareQuoteRecord,
      | "tenantId"
      | "partnerId"
      | "partnerProgramId"
      | "entrySlug"
      | "drtsPassengerId"
    >,
  ) {
    if (
      [
        "tenantId",
        "partnerId",
        "partnerProgramId",
        "entrySlug",
        "drtsPassengerId",
      ].some(
        (k) =>
          quote[k as keyof typeof owner] !== owner[k as keyof typeof owner],
      )
    )
      throw new ApiRequestError(
        403,
        "FARE_QUOTE_FORBIDDEN",
        "The quote belongs to another referral scope.",
      );
    if (
      quote.currency !== "TWD" ||
      quote.fixedPrice !== false ||
      quote.isGuaranteed !== false ||
      typeof quote.quotedFareRuleVersion !== "string" ||
      !quote.quotedFareRuleVersion.trim() ||
      !Number.isSafeInteger(quote.estimatedMin) ||
      !Number.isSafeInteger(quote.estimatedMax) ||
      quote.estimatedMinMinor !== quote.estimatedMin * 100 ||
      quote.estimatedMaxMinor !== quote.estimatedMax * 100 ||
      !Number.isFinite(Date.parse(quote.createdAt)) ||
      !Number.isFinite(Date.parse(quote.expiresAt)) ||
      Date.parse(quote.expiresAt) <= Date.parse(quote.createdAt) ||
      !Number.isSafeInteger(quote.estimatedMinMinor) ||
      !Number.isSafeInteger(quote.estimatedMaxMinor) ||
      quote.estimatedMinMinor < 0 ||
      quote.estimatedMaxMinor < quote.estimatedMinMinor
    )
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Stored quote money is invalid.",
      );
  }

  private referralQuoteView(
    quote: ReferralPassengerFareQuoteRecord | null | undefined,
  ): ReferralPassengerFareQuote | null {
    if (!quote) return null;
    return {
      quoteId: quote.quoteId,
      businessDispatchSubtype: quote.businessDispatchSubtype,
      serviceProductCode: quote.serviceProductCode,
      timingMode: quote.timingMode,
      requestedScheduledAt: quote.requestedScheduledAt,
      pricingAt: quote.pricingAt,
      pickupAddress: quote.pickupAddress,
      dropoffAddress: quote.dropoffAddress,
      pickup: { lat: quote.pickup.lat, lng: quote.pickup.lng },
      dropoff: { lat: quote.dropoff.lat, lng: quote.dropoff.lng },
      vehicleType: quote.vehicleType,
      currency: quote.currency,
      estimatedMin: quote.estimatedMin,
      estimatedMax: quote.estimatedMax,
      estimatedMinMinor: quote.estimatedMinMinor,
      estimatedMaxMinor: quote.estimatedMaxMinor,
      fixedPrice: quote.fixedPrice,
      isGuaranteed: quote.isGuaranteed,
      quotedFareSource: quote.quotedFareSource,
      quotedFareRuleVersion: quote.quotedFareRuleVersion,
      ...(quote.feeDisclosureVersion
        ? { feeDisclosureVersion: quote.feeDisclosureVersion }
        : {}),
      ...(quote.feeContentHash ? { feeContentHash: quote.feeContentHash } : {}),
      createdAt: quote.createdAt,
      expiresAt: quote.expiresAt,
      consumedByOrderId: quote.consumedByOrderId,
      consumedAt: quote.consumedAt,
    };
  }

  async getReferralFeeStatus(
    identity?: BootstrapRequestIdentity | null,
  ): Promise<ReferralFeeStatus> {
    const { owner } = await this.referralAuthority(identity);
    const ack =
      await this.ownedMobilityRepository!.findReferralFeeAcknowledgement(
        owner,
        PASSENGER_FEE_DISCLOSURE_VERSION,
      );
    if (ack && ack.contentHash !== PASSENGER_FEE_CONTENT_HASH)
      throw new ApiRequestError(
        503,
        "FEE_DISCLOSURE_UNAVAILABLE",
        "Fee disclosure version/content conflict.",
      );
    return {
      disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
      contentHash: PASSENGER_FEE_CONTENT_HASH,
      acknowledgedAt: ack?.acknowledgedAt ?? null,
    };
  }

  async acknowledgeReferralFees(
    command: AcknowledgeReferralFeesCommand,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<ReferralFeeStatus> {
    const { owner } = await this.referralAuthority(identity);
    if (
      !command ||
      typeof command !== "object" ||
      Array.isArray(command) ||
      Object.keys(command).some(
        (key) => !["disclosureVersion", "acknowledged"].includes(key),
      ) ||
      command.acknowledged !== true
    )
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Explicit fee acknowledgement is required.",
      );
    if (command.disclosureVersion !== PASSENGER_FEE_DISCLOSURE_VERSION)
      throw new ApiRequestError(
        409,
        "FEE_DISCLOSURE_CHANGED",
        "Read the current fee disclosure.",
      );
    const ack = await this.ownedMobilityRepository!.acknowledgeReferralFees(
      owner,
      PASSENGER_FEE_DISCLOSURE_VERSION,
      PASSENGER_FEE_CONTENT_HASH,
    );
    return {
      disclosureVersion: ack.disclosureVersion,
      contentHash: ack.contentHash,
      acknowledgedAt: ack.acknowledgedAt,
    };
  }

  private async requireReferralFeeAgreement(
    quote: ReferralPassengerFareQuoteRecord,
    owner: ReferralFeeOwner,
    tx?: OwnedMobilityQueryExecutor,
  ) {
    if (
      quote.feeDisclosureVersion !== PASSENGER_FEE_DISCLOSURE_VERSION ||
      quote.feeContentHash !== PASSENGER_FEE_CONTENT_HASH
    )
      throw new ApiRequestError(
        409,
        "FEE_DISCLOSURE_CHANGED",
        "Refresh the quote after reading the current fees.",
      );
    const ack =
      await this.ownedMobilityRepository!.findReferralFeeAcknowledgement(
        owner,
        PASSENGER_FEE_DISCLOSURE_VERSION,
        tx,
      );
    if (
      !ack ||
      ack.contentHash !== PASSENGER_FEE_CONTENT_HASH ||
      !Number.isFinite(Date.parse(ack.acknowledgedAt))
    )
      throw new ApiRequestError(
        403,
        "FEE_DISCLOSURE_REQUIRED",
        "A canonical fee agreement is required.",
      );
    return ack;
  }

  async quoteReferralPassengerFare(
    command: ReferralPassengerQuoteCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ): Promise<ReferralPassengerFareQuote> {
    const { entry, owner } = await this.referralAuthority(
      identity,
      command?.entrySlug,
    );
    const intent = this.referralInput(command, false);
    if (
      !this.referralFareRepository ||
      !this.passengerRouteGeoService ||
      !this.serviceAreaService
    )
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Referral fare calculation is unavailable.",
      );
    const pricingAt = intent.requestedScheduledAt ?? new Date().toISOString();
    if (intent.requestedScheduledAt)
      this.assertBookingLeadTime(intent.requestedScheduledAt);
    const [origin, destination] = await Promise.all([
      this.passengerRouteGeoService.resolve(
        {
          addressText: intent.pickupAddress,
          surface: "passenger_entry",
          selectedByActorId: owner.drtsPassengerId,
        },
        requestId,
      ),
      this.passengerRouteGeoService.resolve(
        {
          addressText: intent.dropoffAddress,
          surface: "passenger_entry",
          selectedByActorId: owner.drtsPassengerId,
        },
        requestId,
      ),
    ]);
    const pickup = origin.address,
      dropoff = destination.address;
    if (
      ![pickup.lat, pickup.lng, dropoff.lat, dropoff.lng].every(
        (n) => typeof n === "number" && Number.isFinite(n),
      )
    )
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Both actual route coordinates are required.",
      );
    const serviceAreaEvaluation = this.serviceAreaService.evaluate(
      {
        serviceProductType: entry.businessDispatchSubtype,
        pickup,
        dropoff,
        requestedAt: pricingAt,
      },
      requestId,
    );
    if (
      serviceAreaEvaluation.decision !== "serviceable" ||
      serviceAreaEvaluation.stops.length !== 2 ||
      serviceAreaEvaluation.stops.some(
        (stop) => stop.serviceAreaCodes.length === 0,
      )
    )
      throw new ApiRequestError(
        409,
        "SERVICE_AREA_NOT_SERVICEABLE",
        "Both referral stops need effective service coverage.",
      );
    const tariff = await this.referralFareRepository.publishedTariff(pricingAt);
    if (!tariff)
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "No published fare covers the pickup time.",
      );
    const route = await this.passengerRouteGeoService.route({
      origin: pickup,
      destination: dropoff,
      travelMode: "drive",
      requestedByActorId: owner.drtsPassengerId,
    });
    let estimate;
    try {
      estimate = estimateFare(tariff, { ...route, scheduledAt: pricingAt });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      throw new ApiRequestError(
        503,
        "FARE_QUOTE_UNAVAILABLE",
        "Approved tariff or route metrics are unavailable.",
      );
    }
    const minor = (v: number) => {
      const n = BigInt(v) * 100n;
      if (n > BigInt(Number.MAX_SAFE_INTEGER))
        throw new ApiRequestError(
          503,
          "FARE_QUOTE_UNAVAILABLE",
          "Estimate exceeds monetary bounds.",
        );
      return Number(n);
    };
    const now = Date.now();
    const quote: ReferralPassengerFareQuoteRecord = {
      ...owner,
      quoteId: randomUUID(),
      businessDispatchSubtype: entry.businessDispatchSubtype,
      serviceProductCode: entry.businessDispatchSubtype,
      timingMode: intent.timingMode,
      requestedScheduledAt: intent.requestedScheduledAt,
      pricingAt,
      pickupAddress: intent.pickupAddress,
      dropoffAddress: intent.dropoffAddress,
      pickup: { ...pickup },
      dropoff: { ...dropoff },
      vehicleType: intent.vehicleType,
      currency: "TWD",
      estimatedMin: estimate.estimatedMin,
      estimatedMax: estimate.estimatedMax,
      estimatedMinMinor: minor(estimate.estimatedMin),
      estimatedMaxMinor: minor(estimate.estimatedMax),
      fixedPrice: false,
      isGuaranteed: false,
      quotedFareSource: "platform_pricing_rule",
      quotedFareRuleVersion: tariff.version,
      tariffSnapshot: { ...tariff },
      feeDisclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
      feeContentHash: PASSENGER_FEE_CONTENT_HASH,
      route: { ...route },
      breakdown: { ...estimate.breakdown },
      serviceAreaEvaluation: { ...serviceAreaEvaluation },
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 900000).toISOString(),
      consumedByOrderId: null,
      consumedAt: null,
    };
    await this.ownedMobilityRepository!.insertReferralFareQuoteSnapshot(quote);
    return this.referralQuoteView(quote)!;
  }

  private referralBookingResult(order: OwnedOrderRecord, replayed: boolean) {
    this.orders = [
      order,
      ...this.orders.filter((o) => o.orderId !== order.orderId),
    ];
    return {
      orderId: order.orderId,
      bookingId: order.bookingId ?? order.orderId,
      serviceBucket: "business_dispatch" as const,
      businessDispatchSubtype: order.businessDispatchSubtype!,
      dispatchSemantics: "reservation" as const,
      status: order.status,
      replayed,
      quote: this.referralQuoteView(order.referralPassengerLifecycle?.quote),
      confirmedAt: order.referralPassengerLifecycle?.confirmedAt ?? null,
      feeConfirmation:
        order.referralPassengerLifecycle?.feeConfirmation ?? null,
    };
  }

  private assertReferralOrderOwner(
    order: OwnedOrderRecord,
    owner: Pick<
      ReferralPassengerFareQuoteRecord,
      | "tenantId"
      | "partnerId"
      | "partnerProgramId"
      | "entrySlug"
      | "drtsPassengerId"
    >,
  ) {
    if (
      order.tenantId !== owner.tenantId ||
      order.partnerId !== owner.partnerId ||
      order.partnerProgramId !== owner.partnerProgramId ||
      order.partnerEntrySlug !== owner.entrySlug ||
      order.passenger?.passengerId !== owner.drtsPassengerId
    )
      throw new ApiRequestError(
        403,
        "FARE_QUOTE_FORBIDDEN",
        "Committed order belongs to another referral scope.",
      );
  }

  private assertReferralCommittedIntent(
    order: OwnedOrderRecord,
    owner: Pick<
      ReferralPassengerFareQuoteRecord,
      | "tenantId"
      | "partnerId"
      | "partnerProgramId"
      | "entrySlug"
      | "drtsPassengerId"
    >,
    intent: ReferralBookingIntent,
    key: string,
  ) {
    this.assertReferralOrderOwner(order, owner);
    const life = order.referralPassengerLifecycle;
    if (
      !life?.quote ||
      life.bookingIdempotencyKey !== key ||
      !life.bookingIntent ||
      (
        Object.keys({ ...life.bookingIntent, ...intent }) as Array<
          keyof ReferralBookingIntent
        >
      ).some((k) => life.bookingIntent![k] !== intent[k])
    )
      throw new ApiRequestError(
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "This key belongs to a different original booking intent.",
      );
    this.assertReferralQuoteOwner(life.quote, owner);
  }

  async createReferralPassengerBooking(
    command: CreateReferralPassengerBookingCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
    runtimeProfileCodeHeader?: string,
    idempotencyKeyHeader?: string,
  ): Promise<TenantBookingResult> {
    const { entry, owner } = await this.referralAuthority(
      identity,
      command?.entrySlug,
    );
    const intent = this.referralInput(command, true);
    const key =
      idempotencyKeyHeader?.trim() ||
      command.idempotencyKey?.trim() ||
      undefined;
    if (key && key.length > 255)
      throw new ApiRequestError(
        400,
        "IDEMPOTENCY_KEY_TOO_LONG",
        "Booking key exceeds 255 characters.",
      );
    const repo = this.ownedMobilityRepository!;
    const recover = async () => {
      if (!key) return null;
      const committed = await repo.findReferralOrderByIdempotencyKey(
        owner,
        key,
      );
      if (committed) {
        this.assertReferralCommittedIntent(committed, owner, intent, key);
        return this.referralBookingResult(committed, true);
      }
      const quote = await repo.findReferralFareQuoteSnapshotById(
        intent.quoteId,
      );
      if (!quote) return null;
      this.assertReferralQuoteOwner(quote, owner);
      if (!quote.consumedByOrderId) return null;
      const order = await repo.findOrderById(quote.consumedByOrderId);
      if (!order)
        throw new ApiRequestError(
          503,
          "FARE_QUOTE_UNAVAILABLE",
          "Consumed quote has no committed order.",
        );
      this.assertReferralOrderOwner(order, owner);
      if (order.referralPassengerLifecycle?.bookingIdempotencyKey !== key)
        throw new ApiRequestError(
          409,
          "FARE_QUOTE_ALREADY_CONSUMED",
          "Quote was consumed by another intent.",
        );
      this.assertReferralCommittedIntent(order, owner, intent, key);
      return this.referralBookingResult(order, true);
    };
    const prior = await recover();
    if (prior) return prior;
    const fresh = async () => {
      if (command.feeConfirmed !== true)
        throw new ApiRequestError(
          400,
          "FEE_CONFIRMATION_REQUIRED",
          "Confirm the fees for this order.",
        );
      if (command.feeDisclosureVersion !== PASSENGER_FEE_DISCLOSURE_VERSION)
        throw new ApiRequestError(
          409,
          "FEE_DISCLOSURE_CHANGED",
          "Read and confirm the current fees.",
        );
      const quote = await repo.findReferralFareQuoteSnapshotById(
        intent.quoteId,
      );
      if (!quote)
        throw new ApiRequestError(
          404,
          "FARE_QUOTE_NOT_FOUND",
          "Quote not found.",
        );
      this.assertReferralQuoteOwner(quote, owner);
      await this.requireReferralFeeAgreement(quote, owner);
      if (quote.consumedByOrderId) {
        const existing = await recover();
        if (existing) return existing;
        throw new ApiRequestError(
          409,
          "FARE_QUOTE_ALREADY_CONSUMED",
          "Quote has already been consumed.",
        );
      }
      if (Date.parse(quote.expiresAt) <= Date.now())
        throw new ApiRequestError(
          409,
          "FARE_QUOTE_EXPIRED",
          "Refresh the expired estimate.",
        );
      if (
        quote.businessDispatchSubtype !== entry.businessDispatchSubtype ||
        quote.serviceProductCode !== entry.businessDispatchSubtype ||
        [
          "pickupAddress",
          "dropoffAddress",
          "timingMode",
          "requestedScheduledAt",
          "vehicleType",
        ].some(
          (k) =>
            quote[k as keyof typeof quote] !== intent[k as keyof typeof intent],
        )
      )
        throw new ApiRequestError(
          409,
          "FARE_QUOTE_MISMATCH",
          "The quote does not match the current route/time/product intent.",
        );
      if (intent.requestedScheduledAt)
        this.assertBookingLeadTime(intent.requestedScheduledAt);
      // The normal passenger directory is real; no PAX account or fabricated quote owner is introduced.
      try {
        this.tenantPartnerService!.getPassengerMasterRecord(
          owner.tenantId,
          owner.drtsPassengerId,
        );
      } catch (error) {
        if (
          !(error instanceof ApiRequestError) ||
          error.code !== "PASSENGER_NOT_FOUND"
        )
          throw error;
        if (
          !intent.passengerName ||
          !/^\+?\d{8,15}$/.test(intent.passengerPhone)
        )
          throw new ApiRequestError(
            400,
            "VALIDATION_ERROR",
            "A real passenger name and contact phone are required.",
          );
        await this.tenantPartnerService!.upsertPassenger(owner.tenantId, {
          passengerId: owner.drtsPassengerId,
          fullName: intent.passengerName,
          mobile: intent.passengerPhone,
        });
      }
      const start = intent.requestedScheduledAt ?? new Date().toISOString();
      return await this.createTenantBooking(
        {
          businessDispatchSubtype: entry.businessDispatchSubtype,
          direction: "pickup",
          pickup: { ...quote.pickup, address: intent.pickupAddress },
          dropoff: { ...quote.dropoff, address: intent.dropoffAddress },
          reservationWindowStart: start,
          reservationWindowEnd: new Date(
            Date.parse(start) + 3600000,
          ).toISOString(),
          passengerId: owner.drtsPassengerId,
          passenger: {
            passengerId: owner.drtsPassengerId,
            name: intent.passengerName,
            phone: intent.passengerPhone,
          },
          ...(intent.vehicleType
            ? { vehiclePreference: intent.vehicleType }
            : {}),
          partnerEntrySlug: owner.entrySlug,
        },
        owner.tenantId,
        identity,
        requestId,
        runtimeProfileCodeHeader,
        undefined,
        {
          isImmediateReferral: intent.timingMode === "immediate",
          writeReferralNotificationRoute: true,
          verifiedServerQuote: quote,
          referralPassengerLifecyclePatch: {
            ...(key ? { bookingIdempotencyKey: key } : {}),
            bookingIntent: intent,
          },
        },
      );
    };
    try {
      if (!key) {
        const created = await fresh();
        const order = await repo.findOrderById(created.orderId);
        if (!order)
          throw new ApiRequestError(
            503,
            "FARE_QUOTE_UNAVAILABLE",
            "Committed booking readback is unavailable.",
          );
        return this.referralBookingResult(order, false);
      }
      const result =
        await this.getIdempotencyService().execute<TenantBookingResult>({
          scope:
            "referral_booking:v1:" +
            createHash("sha256")
              .update(JSON.stringify(Object.values(owner)))
              .digest("hex"),
          idempotencyKey: key,
          tenantId: owner.tenantId,
          actorId: owner.drtsPassengerId,
          requestPath: "/partner/referral/passenger/bookings",
          required: false,
          payload: { ...owner, ...intent, key },
          execute: async () => ({ data: await fresh(), statusCode: 201 }),
        });
      const order = await repo.findOrderById(result.data.orderId);
      if (!order)
        throw new ApiRequestError(
          503,
          "FARE_QUOTE_UNAVAILABLE",
          "Committed booking readback is unavailable.",
        );
      this.assertReferralCommittedIntent(order, owner, intent, key);
      return this.referralBookingResult(
        order,
        result.isReplay || result.data.replayed === true,
      );
    } catch (error) {
      if (
        error instanceof ApiRequestError &&
        (error.getStatus() === 403 ||
          [
            "IDEMPOTENCY_KEY_REUSED",
            "VALIDATION_ERROR",
            "PRICING_AUTHORITY_FORBIDDEN",
          ].includes(error.code))
      )
        throw error;
      const committed = await recover();
      if (committed) return committed;
      throw error;
    }
  }

  private resolveReferralTripDetails(
    order: OwnedOrderRecord,
    currentAssignments?: readonly DispatchAssignmentRecord[],
  ) {
    const assignment = (currentAssignments ?? this.dispatchAssignments).find(
      (a) =>
        a.orderId === order.orderId &&
        ["assigned", "accepted"].includes(a.status),
    );
    const task = currentAssignments
      ? undefined
      : this.driverTasks.find(
          (t) =>
            t.orderId === order.orderId &&
            !["cancelled", "rejected"].includes(t.status),
        );

    const candidate = (
      currentAssignments
        ? undefined
        : (order as unknown as Record<string, unknown>).dispatchCandidate
    ) as
      | {
          driverName?: string;
          plateNumber?: string;
          driverPhoneMasked?: string;
        }
      | undefined;

    let driverName: string | null = candidate?.driverName ?? null;
    let plateNumber: string | null = candidate?.plateNumber ?? null;
    const driverPhoneMasked: string | null =
      candidate?.driverPhoneMasked ?? null;

    const driverId = task?.driverId ?? assignment?.driverId;
    const vehicleId = task?.vehicleId ?? assignment?.vehicleId;

    if (driverId && this.regulatoryRegistryService) {
      const driver = this.regulatoryRegistryService
        .listDrivers()
        .find((d) => d.driverId === driverId);
      if (driver?.name) {
        driverName = driver.name;
      }
    }

    if (vehicleId && this.regulatoryRegistryService) {
      const vehicle = this.regulatoryRegistryService
        .listVehicles()
        .find((v) => v.vehicleId === vehicleId);
      if (vehicle?.plateNo) {
        plateNumber = vehicle.plateNo;
      }
    }

    let fareTotal: number | null = null;
    if (order.status === "completed" && task?.status === "completed") {
      if (
        task.fare &&
        ["NTD", "TWD"].includes(task.fare.currency) &&
        Number.isSafeInteger(task.fare.amountMinor) &&
        task.fare.amountMinor >= 0
      ) {
        fareTotal = task.fare.amountMinor / 100;
      }
    }

    return {
      assignment,
      task,
      driverName,
      plateNumber,
      driverPhoneMasked,
      fareTotal,
    };
  }

  private referralCancellationWindow(
    order: OwnedOrderRecord,
  ): ReferralPassengerCancellationWindow {
    // The command remains the authority. Do not duplicate its status allowlist
    // or turn unrelated errors into a fabricated cancellation decision.
    let canCancel = true;
    try {
      this.assertOrderCancelable(order);
    } catch (error) {
      if (
        error instanceof ApiRequestError &&
        error.getStatus() === HttpStatus.CONFLICT &&
        error.code === "ORDER_NOT_CANCELABLE"
      ) {
        canCancel = false;
      } else {
        throw error;
      }
    }
    let deadline: number | null = null;
    if (order.dispatchSemantics === "reservation") {
      const cutoff = order.cancelableUntil
        ? Date.parse(order.cancelableUntil)
        : Number.NaN;
      // Missing/invalid cutoffs do not close the original reservation command.
      // A finite grace date alone cannot invent an expiry for that branch.
      if (Number.isFinite(cutoff)) {
        deadline = cutoff;
        const created = Date.parse(order.createdAt);
        const grace = created + REFERRAL_PASSENGER_CANCEL_WINDOW_MS;
        if (
          order.partnerEntrySlug &&
          order.status === "created" &&
          Number.isFinite(created) &&
          Number.isFinite(new Date(grace).getTime())
        ) {
          deadline = Math.max(deadline, grace);
        }
      }
    }
    return {
      canCancel,
      cancelableUntil:
        deadline === null ? null : new Date(deadline).toISOString(),
      asOf: new Date().toISOString(),
    };
  }

  private async resolveReferralPassengerLiveTracking(
    order: OwnedOrderRecord,
    context: OwnedOrderActionContext | null,
  ): Promise<import("@drts/contracts").ReferralPassengerLiveTracking | null> {
    const activeStatuses = [
      "assigned",
      "driver_accepted",
      "enroute_pickup",
      "arrived_pickup",
      "on_trip",
    ];
    if (!activeStatuses.includes(order.status) || !context) return null;
    const assignment = context.dispatchAssignments.find(
      (a) =>
        a.orderId === order.orderId &&
        ["assigned", "accepted"].includes(a.status),
    );
    const task =
      assignment &&
      context.driverTasks.find(
        (t) =>
          t.orderId === order.orderId &&
          t.assignmentId === assignment.assignmentId &&
          t.driverId === assignment.driverId &&
          t.vehicleId === assignment.vehicleId &&
          !["completed", "cancelled", "rejected"].includes(t.status),
      );
    if (!assignment || !task || !this.regulatoryRegistryService) return null;
    if (order.status === "on_trip" && task.status !== "on_trip") return null;
    const result: import("@drts/contracts").ReferralPassengerLiveTracking = {
      assignmentId: assignment.assignmentId,
      driverId: assignment.driverId,
      vehicleId: assignment.vehicleId,
      observedAt: new Date().toISOString(),
      locationFreshness: "missing",
      location: null,
      pickupEta: null,
      dropoffRoute: null,
      pickupPoint:
        order.pickup.lat != null && order.pickup.lng != null
          ? { lat: order.pickup.lat, lng: order.pickup.lng }
          : null,
      dropoffPoint:
        order.dropoff.lat != null && order.dropoff.lng != null
          ? { lat: order.dropoff.lat, lng: order.dropoff.lng }
          : null,
    };
    try {
      const current =
        await this.regulatoryRegistryService.getDriverTrackingStatus(
          assignment.driverId,
        );
      if (
        !current ||
        current.driverId !== assignment.driverId ||
        current.currentVehicleId !== assignment.vehicleId ||
        (current.currentTaskId && current.currentTaskId !== task.taskId)
      )
        return result;
      const point = current.currentLocation;
      // Prefer the actual GPS observation time over server receive time, matching
      // the same -5s..60s window the dropoff/route validation below already
      // enforces; a buffered-upload fix stays "fresh" by receipt time alone but
      // must not pass a live pickup/dropoff ETA to the referral passenger.
      const pointObservationAgeMs = point
        ? Date.now() - Date.parse(point.recordedAt)
        : NaN;
      const isPointObservationCurrent =
        Number.isFinite(pointObservationAgeMs) &&
        pointObservationAgeMs >= -5_000 &&
        pointObservationAgeMs < 60_000;
      const passengerLocationFreshness =
        current.locationFreshness === "fresh" && !isPointObservationCurrent
          ? "stale"
          : current.locationFreshness;
      result.locationFreshness = passengerLocationFreshness;
      result.location = point
        ? {
            lat: point.lat,
            lng: point.lng,
            accuracyM: point.accuracyM,
            recordedAt: point.recordedAt,
          }
        : null;
      if (passengerLocationFreshness !== "fresh" || !point) return result;
      if (
        ["assigned", "driver_accepted", "enroute_pickup"].includes(
          order.status,
        ) &&
        order.pickup.lat != null &&
        order.pickup.lng != null
      ) {
        // The existing Driver ETA is a Haversine/average-speed estimate.
        // Bind its actual producer inputs to this observed assignment/point,
        // rather than relabeling another observation or destination.
        const eta = await this.regulatoryRegistryService
          .getDriverEta(assignment.driverId, order.pickup.lat, order.pickup.lng)
          .catch(() => null);
        if (
          eta &&
          eta.driverId === assignment.driverId &&
          eta.driverLocation?.driverId === assignment.driverId &&
          eta.driverLocation.lat === point.lat &&
          eta.driverLocation.lng === point.lng &&
          eta.driverLocation.accuracyM === point.accuracyM &&
          eta.driverLocation.recordedAt === point.recordedAt &&
          eta.driverLocation.updatedAt === point.updatedAt &&
          eta.destination?.lat === order.pickup.lat &&
          eta.destination.lng === order.pickup.lng &&
          Number.isFinite(eta.etaMinutes) &&
          eta.etaMinutes >= 0 &&
          isIso8601InstantWithTimezone(eta.calculatedAt) &&
          Date.now() - Date.parse(eta.calculatedAt) >= -5000 &&
          Date.now() - Date.parse(eta.calculatedAt) < 60_000
        ) {
          result.pickupEta = {
            minutes: eta.etaMinutes,
            calculatedAt: eta.calculatedAt,
            estimatedArrivalAt: new Date(
              Date.parse(eta.calculatedAt) + eta.etaMinutes * 60_000,
            ).toISOString(),
          };
        }
      } else if (
        order.status === "on_trip" &&
        current.currentTaskId === task.taskId &&
        this.passengerRouteGeoService &&
        order.dropoff.lat != null &&
        order.dropoff.lng != null
      ) {
        const route = await this.passengerRouteGeoService
          .route({
            origin: { lat: point.lat, lng: point.lng },
            destination: { lat: order.dropoff.lat, lng: order.dropoff.lng },
            travelMode: "drive",
            locale: "zh-TW",
          })
          .catch(() => null);
        if (
          route &&
          Number.isFinite(route.distanceMeters) &&
          route.distanceMeters >= 0 &&
          Number.isFinite(route.durationSeconds) &&
          route.durationSeconds >= 0 &&
          isIso8601InstantWithTimezone(route.generatedAt) &&
          Date.now() - Date.parse(route.generatedAt) >= -5000 &&
          Date.now() - Date.parse(route.generatedAt) < 60_000
        ) {
          result.dropoffRoute = {
            remainingDistanceMeters: route.distanceMeters,
            remainingDurationSeconds: route.durationSeconds,
            generatedAt: route.generatedAt,
            estimatedArrivalAt: new Date(
              Date.parse(route.generatedAt) + route.durationSeconds * 1000,
            ).toISOString(),
            provider: route.provider,
          };
        }
      }
      // A newer assignment, completed task or newer GPS observation must not
      // relabel an advisory response obtained while awaiting the route provider.
      const latest = await this.ownedMobilityRepository!.loadOrderActionContext(
        { orderId: order.orderId },
      );
      const latestOrder = latest?.orders.find(
        (o) => o.orderId === order.orderId,
      );
      const sameAssignment = latest?.dispatchAssignments.some(
        (a) =>
          a.assignmentId === assignment.assignmentId &&
          a.driverId === assignment.driverId &&
          a.vehicleId === assignment.vehicleId &&
          ["assigned", "accepted"].includes(a.status),
      );
      const sameTask = latest?.driverTasks.some(
        (t) =>
          t.taskId === task.taskId &&
          t.orderId === order.orderId &&
          t.assignmentId === assignment.assignmentId &&
          t.driverId === assignment.driverId &&
          t.vehicleId === assignment.vehicleId &&
          !["completed", "cancelled", "rejected"].includes(t.status),
      );
      const latestCurrent =
        await this.regulatoryRegistryService.getDriverTrackingStatus(
          assignment.driverId,
        );
      // The provider await above can take long enough for this same GPS fix to
      // age past the observation window; recheck recordedAt age here too, not
      // just whether the receipt-time classification or identity changed.
      const finalPointAgeMs = Date.now() - Date.parse(point.recordedAt);
      if (
        !latestOrder ||
        latestOrder.status !== order.status ||
        !sameAssignment ||
        !sameTask ||
        latestCurrent.currentVehicleId !== assignment.vehicleId ||
        latestCurrent.currentTaskId !== current.currentTaskId ||
        latestCurrent.locationFreshness !== "fresh" ||
        !Number.isFinite(finalPointAgeMs) ||
        finalPointAgeMs < -5_000 ||
        finalPointAgeMs >= 60_000 ||
        latestCurrent.currentLocation?.recordedAt !== point.recordedAt ||
        latestCurrent.currentLocation?.lat !== point.lat ||
        latestCurrent.currentLocation?.lng !== point.lng
      )
        return null;
      return result;
    } catch {
      // Tracking is advisory; the canonical same-order trip remains readable.
      return { ...result, pickupEta: null, dropoffRoute: null };
    }
  }

  async getReferralPassengerActiveTrip(
    identity?: BootstrapRequestIdentity | null,
  ): Promise<ReferralPassengerActiveTripResult> {
    if (
      !identity ||
      identity.realm !== "partner" ||
      identity.actorType !== "referral_passenger"
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "REFERRAL_PASSENGER_IDENTITY_REQUIRED",
        "Referral passenger active trip lookup requires an active referral_passenger identity.",
      );
    }

    await this.referralAuthority(identity);
    const passengerId = identity.drtsPassengerId ?? identity.actorId;

    let activeOrder: OwnedOrderRecord | undefined;
    for (const o of await this.ownedMobilityRepository!.listOrdersForRead()) {
      if (
        o.partnerEntrySlug === identity.partnerEntrySlug &&
        o.passenger?.passengerId === passengerId &&
        o.status !== "completed" &&
        o.status !== "cancelled" &&
        o.status !== "dispatch_failed" &&
        o.status !== "dispatch_timeout" &&
        o.status !== "no_supply"
      ) {
        if (o.tenantId === null && this.tenantPartnerService) {
          const route =
            await this.partnerNotificationNavigationRepository?.findByOrderId(
              o.orderId,
            );
          if (
            !route ||
            route.tenantId !== identity.tenantId ||
            route.partnerId !== (identity.partnerId || null)
          ) {
            continue;
          }
        } else if (o.tenantId !== null && o.tenantId !== identity.tenantId) {
          continue;
        }

        if (
          (o.partnerId || null) !== (identity.partnerId || null) ||
          (o.partnerProgramId || null) !== (identity.partnerProgramId || null)
        ) {
          continue;
        }
        activeOrder = o;
        break;
      }
    }

    if (!activeOrder) {
      return { active: false, trip: null };
    }

    // Enterprise assignments do not have multi_taxi_direct disclosures. Read
    // their current same-order aggregate, never an old reader's task/candidate.
    const context = await this.ownedMobilityRepository!.loadOrderActionContext({
      orderId: activeOrder.orderId,
    });
    const details = this.resolveReferralTripDetails(
      activeOrder,
      context?.dispatchAssignments ?? [],
    );
    const isRated = Boolean(this.getReferralLifecycle(activeOrder)?.rating);
    const liveTracking = await this.resolveReferralPassengerLiveTracking(
      activeOrder,
      context,
    );
    const cancellationWindow = this.referralCancellationWindow(activeOrder);

    return {
      active: true,
      trip: {
        orderId: activeOrder.orderId,
        orderNo: activeOrder.orderNo,
        status: activeOrder.status,
        statusCode: activeOrder.status,
        etaMin: liveTracking?.pickupEta?.minutes ?? null,
        liveTracking,
        cancelWindowMin:
          cancellationWindow.canCancel && cancellationWindow.cancelableUntil
            ? Math.max(
                0,
                Math.ceil(
                  (Date.parse(cancellationWindow.cancelableUntil) -
                    Date.parse(cancellationWindow.asOf)) /
                    60_000,
                ),
              )
            : 0,
        cancellationWindow,
        pickupAddress: activeOrder.pickup.address,
        dropoffAddress: activeOrder.dropoff.address,
        driverName: details.driverName,
        driverPhoneMasked: details.driverPhoneMasked,
        plateNumber: details.plateNumber,
        vehicleType:
          activeOrder.serviceProductCode ??
          activeOrder.businessDispatchSubtype ??
          "standard",
        estimatedFare:
          activeOrder.referralPassengerLifecycle?.quote?.estimatedMin ?? null,
        createdAt: activeOrder.createdAt ?? new Date().toISOString(),
        updatedAt: activeOrder.updatedAt ?? new Date().toISOString(),
        rated: isRated,
        quote: this.referralQuoteView(
          activeOrder.referralPassengerLifecycle?.quote,
        ),
        confirmedAt:
          activeOrder.referralPassengerLifecycle?.confirmedAt ?? null,
        feeConfirmation:
          activeOrder.referralPassengerLifecycle?.feeConfirmation ?? null,
        rating: this.referralRatingResult(activeOrder),
      },
    };
  }

  async listReferralPassengerHistory(
    identity?: BootstrapRequestIdentity | null,
  ): Promise<{ items: ReferralPassengerHistoryItem[] }> {
    if (
      !identity ||
      identity.realm !== "partner" ||
      identity.actorType !== "referral_passenger"
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "REFERRAL_PASSENGER_IDENTITY_REQUIRED",
        "Referral passenger history lookup requires an active referral_passenger identity.",
      );
    }

    await this.referralAuthority(identity);
    const passengerId = identity.drtsPassengerId ?? identity.actorId;

    this.driverTasks =
      await this.ownedMobilityRepository!.listDriverTasksForRead();
    const passengerOrders: OwnedOrderRecord[] = [];
    for (const o of (
      await this.ownedMobilityRepository!.listOrdersForRead()
    ).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))) {
      if (
        o.partnerEntrySlug !== identity.partnerEntrySlug ||
        o.passenger?.passengerId !== passengerId
      ) {
        continue;
      }

      if (o.tenantId === null && this.tenantPartnerService) {
        const route =
          await this.partnerNotificationNavigationRepository?.findByOrderId(
            o.orderId,
          );
        if (
          !route ||
          route.tenantId !== identity.tenantId ||
          route.partnerId !== (identity.partnerId || null)
        ) {
          continue;
        }
      } else if (o.tenantId !== null && o.tenantId !== identity.tenantId) {
        continue;
      }

      if (
        (o.partnerId || null) !== (identity.partnerId || null) ||
        (o.partnerProgramId || null) !== (identity.partnerProgramId || null)
      ) {
        continue;
      }

      passengerOrders.push(o);
    }

    return {
      items: passengerOrders.map((o) => {
        const details = this.resolveReferralTripDetails(o);
        const completedAt = (o as unknown as Record<string, unknown>)
          .completedAt as string | undefined;
        return {
          orderId: o.orderId,
          orderNo: o.orderNo,
          status: o.status,
          pickupAddress: o.pickup.address,
          dropoffAddress: o.dropoff.address,
          fareTotal: details.fareTotal,
          formattedFare:
            details.fareTotal === null
              ? "實際車資待確認"
              : `NT$ ${details.fareTotal}`,
          quote: this.referralQuoteView(o.referralPassengerLifecycle?.quote),
          confirmedAt: o.referralPassengerLifecycle?.confirmedAt ?? null,
          feeConfirmation:
            o.referralPassengerLifecycle?.feeConfirmation ?? null,
          rating: this.referralRatingResult(o),
          cancelledAt: o.cancelledAt ?? null,
          completedAt: completedAt ?? details.task?.completedAt ?? null,
          createdAt: o.createdAt ?? new Date().toISOString(),
        };
      }),
    };
  }

  async getReferralPassengerReceiptPdf(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<import("@drts/contracts").ReferralPassengerReceiptPdfDocument> {
    const receipt = await this.getReferralPassengerReceipt(orderId, identity);
    const { renderReferralReceiptDocument } =
      await import("./referral-receipt-document");
    return renderReferralReceiptDocument(receipt);
  }

  async getReferralPassengerReceipt(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<ReferralPassengerReceipt> {
    if (
      !identity ||
      identity.realm !== "partner" ||
      identity.actorType !== "referral_passenger"
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "REFERRAL_PASSENGER_IDENTITY_REQUIRED",
        "Receipt lookup requires an active referral_passenger identity.",
      );
    }

    await this.referralAuthority(identity);
    const passengerId = identity.drtsPassengerId ?? identity.actorId;

    const order = await this.ownedMobilityRepository!.findOrderById(orderId);
    if (!order)
      throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order not found.");
    await this.assertPartnerOrderIdentityAsync(identity, order);

    if (
      order.passenger?.passengerId &&
      order.passenger.passengerId !== passengerId
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PASSENGER_SCOPE_MISMATCH",
        "Authenticated referral passenger cannot view receipt of another passenger.",
      );
    }

    if (order.status !== "completed")
      throw new ApiRequestError(
        409,
        "PASSENGER_RECEIPT_TRIP_NOT_COMPLETED",
        "The owned trip is not completed.",
      );
    this.driverTasks =
      await this.ownedMobilityRepository!.listDriverTasksForRead();
    const details = this.resolveReferralTripDetails(order);

    const maskName = (name?: string | null) => {
      if (!name) return "乘客";
      const parts = name.trim().split(/\s+/);
      if (parts.length > 1 && parts[0] && parts[parts.length - 1]) {
        return `${parts[0][0]}. ${parts[parts.length - 1]}`;
      }
      return name.length > 0 ? `${name[0]}*` : "乘客";
    };

    const maskPhone = (phone?: string | null) => {
      if (!phone) return "未提供";
      const cleaned = phone.replace(/[^\d+]/g, "");
      if (cleaned.length >= 10) {
        return `${cleaned.slice(0, 4)}-***-${cleaned.slice(-3)}`;
      }
      return "未提供";
    };

    const total = details.fareTotal;
    const captured = details.task?.actualFareBreakdown;
    const hasComponents =
      total !== null &&
      captured &&
      [
        captured.startMinor,
        captured.distanceMinor,
        captured.delayMinor,
        captured.nightMinor,
      ].every((n) => Number.isSafeInteger(n) && n >= 0);
    // Actual completion facts only. Never derive components or an actual total
    // from a quote, percentages or an assumed toll/total convention.
    const fareBase = hasComponents ? captured.startMinor / 100 : null;
    const fareDistance = hasComponents ? captured.distanceMinor / 100 : null;
    const fareTime = hasComponents ? captured.delayMinor / 100 : null;
    const fareNight = hasComponents ? captured.nightMinor / 100 : null;
    const completedAt = (order as unknown as Record<string, unknown>)
      .completedAt as string | undefined;
    const e04 = await this.referralReceiptE04Facts(order, details.task);

    return {
      orderId: order.orderId,
      orderNo: order.orderNo,
      status: order.status,
      completedAt: completedAt ?? details.task?.completedAt ?? null,
      passengerNameMasked: maskName(order.passenger?.name),
      passengerPhoneMasked: maskPhone(order.passenger?.phone),
      driverName: details.driverName,
      plateNumber: details.plateNumber,
      vehicleType:
        order.serviceProductCode ?? order.businessDispatchSubtype ?? "standard",
      pickupAddress: order.pickup.address,
      dropoffAddress: order.dropoff.address,
      fareBase,
      fareDistance,
      fareTime,
      fareNight,
      totalFare: total,
      formattedTotal: total === null ? "實際車資待確認" : `NT$ ${total}`,
      paymentChannel: "付款及結算狀態未提供",
      quote: this.referralQuoteView(order.referralPassengerLifecycle?.quote),
      confirmedAt: order.referralPassengerLifecycle?.confirmedAt ?? null,
      feeConfirmation:
        order.referralPassengerLifecycle?.feeConfirmation ?? null,
      downloadUrl: `/api/referral/receipt/${order.orderId}/download`,
      ...e04,
    };
  }

  /**
   * E-04 fields for the informal Referral receipt, read from the same
   * completed task, registry, operator and payment-method authorities that
   * `captureMultiTaxiE04` uses. Read-only: this never issues a certificate,
   * persists a snapshot or asserts payment. Absent authority stays null.
   */
  private async referralReceiptE04Facts(
    order: OwnedOrderRecord,
    task: DriverTaskRecord | undefined,
  ): Promise<
    Pick<
      ReferralPassengerReceipt,
      | "fleetOperatorName"
      | "driverSurname"
      | "driverSurnameSource"
      | "driverRegistrationMasked"
      | "pickupAt"
      | "dropoffAt"
      | "distanceMeters"
      | "paymentMethodDisplay"
      | "certificateNo"
    >
  > {
    const completed = task?.status === "completed" ? task : undefined;
    const instant = (value: string | null | undefined) =>
      value && Number.isFinite(Date.parse(value)) ? value : null;
    const operatorId = order.operatingAuthorizationId
      ? await this.receiptRegistryRepository?.findCompletionOperatorId(
          order.operatingAuthorizationId,
        )
      : null;
    const fleetOperatorName = operatorId
      ? await this.receiptFleetRepository?.findReceiptOperatorName(operatorId)
      : null;
    const paymentMethodDisplay = order.passenger?.passengerId
      ? await this.receiptPaymentMethods?.getReceiptDisplay(
          order.passenger.passengerId,
          order.paymentMethodTokenRef,
        )
      : null;
    const identity =
      completed?.driverId &&
      this.regulatoryRegistryService.getDriverCompletionReceiptIdentity
        ? await this.regulatoryRegistryService.getDriverCompletionReceiptIdentity(
            completed.driverId,
          )
        : null;
    // The completion-time snapshot on the task wins over the live profile.
    const surname = completed?.driverSurname?.trim()
      ? {
          driverSurname: completed.driverSurname,
          driverSurnameSource: completed.driverSurnameSource ?? null,
        }
      : identity?.surname
        ? {
            driverSurname: identity.surname.driverSurname,
            driverSurnameSource: identity.surname.driverSurnameSource,
          }
        : { driverSurname: null, driverSurnameSource: null };
    const km = completed?.actualDistanceKm;
    return {
      fleetOperatorName: fleetOperatorName ?? null,
      ...surname,
      driverRegistrationMasked: identity?.driverRegistrationMasked ?? null,
      pickupAt: instant(completed?.startedAt),
      dropoffAt: instant(completed?.completedAt),
      distanceMeters:
        typeof km === "number" && Number.isFinite(km) && km >= 0
          ? Math.round(km * 1000)
          : null,
      paymentMethodDisplay: paymentMethodDisplay ?? null,
      // Formal E-04 issuance is multi_taxi_direct only and is not reachable
      // from this projection; an order number is never presented as one.
      certificateNo: null,
    };
  }

  /** The persisted order, only when it belongs to this referral passenger. */
  async requireOwnedReferralPassengerOrder(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ): Promise<OwnedOrderRecord> {
    if (
      !identity ||
      identity.realm !== "partner" ||
      identity.actorType !== "referral_passenger"
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "REFERRAL_PASSENGER_IDENTITY_REQUIRED",
        "This action requires an active referral_passenger identity.",
      );
    }
    await this.referralAuthority(identity);
    const order = await this.ownedMobilityRepository!.findOrderById(orderId);
    if (!order)
      throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order not found.");
    await this.assertPartnerOrderIdentityAsync(identity, order);
    if (
      order.passenger?.passengerId !==
      (identity.drtsPassengerId ?? identity.actorId)
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PASSENGER_SCOPE_MISMATCH",
        "The order belongs to another referral passenger.",
      );
    }
    return order;
  }

  async cancelReferralPassengerTrip(
    orderId: string,
    command: CancelReferralPassengerTripCommand,
    identity?: BootstrapRequestIdentity | null,
    requestId?: string,
  ): Promise<OwnedOrderRecord> {
    if (
      !identity ||
      identity.realm !== "partner" ||
      identity.actorType !== "referral_passenger"
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "REFERRAL_PASSENGER_IDENTITY_REQUIRED",
        "Cancelling a referral trip requires an active referral_passenger identity.",
      );
    }

    await this.referralAuthority(identity);
    const passengerId = identity.drtsPassengerId ?? identity.actorId;

    const order = await this.ownedMobilityRepository!.findOrderById(orderId);
    if (!order)
      throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order not found.");
    await this.assertPartnerOrderIdentityAsync(identity, order);

    if (
      order.passenger?.passengerId &&
      order.passenger.passengerId !== passengerId
    ) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "PASSENGER_SCOPE_MISMATCH",
        "Authenticated referral passenger cannot cancel another passenger's trip.",
      );
    }

    if (order.status === "cancelled") {
      return order;
    }
    this.orders = [order, ...this.orders.filter((o) => o.orderId !== orderId)];
    return await this.cancelOwnedOrder(
      orderId,
      {
        reason: command.reason || "Cancelled by referral passenger",
      },
      requestId,
    );
  }

  private referralRatingResult(
    order: OwnedOrderRecord,
  ): ReferralPassengerRatingResult | null {
    const rating = order.referralPassengerLifecycle?.rating;
    if (!rating) return null;
    if (
      rating.policyVersion !== "legacy" &&
      (rating.policyVersion !== "referral_rating_v1" ||
        typeof rating.contactRequested !== "boolean" ||
        (rating.score <= 2 &&
          (!rating.complaintCaseNo || !rating.createdTimelineId)))
    )
      throw new ApiRequestError(
        503,
        "PASSENGER_COMPLAINT_STORAGE_UNAVAILABLE",
        "Stored rating provenance is incomplete.",
      );
    return {
      orderId: order.orderId,
      score: rating.score,
      tags: rating.tags,
      comment: rating.comment ?? null,
      contactRequested: rating.contactRequested ?? null,
      complaintCaseNo: rating.complaintCaseNo ?? null,
      submittedAt: rating.submittedAt,
    };
  }

  async submitReferralPassengerRating(
    orderId: string,
    command: SubmitReferralPassengerRatingCommand,
    identity?: BootstrapRequestIdentity | null,
  ) {
    const { owner } = await this.referralAuthority(identity);
    if (
      !command ||
      command.orderId !== orderId ||
      !Number.isInteger(command.score) ||
      command.score < 1 ||
      command.score > 5 ||
      (command.tags !== undefined &&
        (!Array.isArray(command.tags) ||
          command.tags.some((t) => typeof t !== "string" || t.length > 100))) ||
      (command.comment !== undefined &&
        (typeof command.comment !== "string" ||
          command.comment.length > 2000)) ||
      (command.contactRequested !== undefined &&
        typeof command.contactRequested !== "boolean") ||
      (command.idempotencyKey !== undefined &&
        (typeof command.idempotencyKey !== "string" ||
          !command.idempotencyKey.trim() ||
          command.idempotencyKey.length > 255)) ||
      Object.keys(command).some(
        (k) =>
          ![
            "orderId",
            "score",
            "tags",
            "comment",
            "contactRequested",
            "idempotencyKey",
          ].includes(k),
      )
    )
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Invalid referral rating.",
      );
    const tags = this.normalizeReferralRatingTags(command.tags),
      comment = command.comment?.trim() || null;
    const verify = (order: OwnedOrderRecord) => {
      if (
        order.tenantId !== owner.tenantId ||
        order.partnerId !== owner.partnerId ||
        order.partnerProgramId !== owner.partnerProgramId ||
        order.partnerEntrySlug !== owner.entrySlug ||
        order.passenger?.passengerId !== owner.drtsPassengerId
      )
        throw new ApiRequestError(
          403,
          "PARTNER_SCOPE_MISMATCH",
          "Rating belongs to another referral passenger.",
        );
      if (order.status !== "completed")
        throw new ApiRequestError(
          409,
          "PASSENGER_RATING_TRIP_NOT_COMPLETED",
          "Only a completed own trip can be rated.",
        );
    };
    const match = (order: OwnedOrderRecord) => {
      const existing = order.referralPassengerLifecycle?.rating;
      if (!existing) return false;
      this.assertIdempotentReferralRating(
        existing,
        command.score,
        tags,
        comment,
      );
      this.referralRatingResult(order);
      if (
        existing.policyVersion !== "legacy" &&
        existing.contactRequested !== command.contactRequested
      )
        throw new ApiRequestError(
          409,
          "PASSENGER_RATING_ALREADY_SUBMITTED",
          "A different contact preference was already submitted.",
        );
      return true;
    };
    let committed: OwnedOrderRecord;
    try {
      committed = await this.ownedMobilityRepository!.withTransaction(
        async (tx) => {
          const current =
            await this.ownedMobilityRepository!.findOrderForUpdate(tx, orderId);
          if (!current)
            throw new ApiRequestError(
              404,
              "ORDER_NOT_FOUND",
              "Order not found.",
            );
          const order = current.order;
          verify(order);
          if (match(order)) return order;
          if (typeof command.contactRequested !== "boolean")
            throw new ApiRequestError(
              400,
              "VALIDATION_ERROR",
              "Explicit contact preference is required.",
            );
          if (command.score <= 2 && !this.referralComplaintService)
            throw new ApiRequestError(
              503,
              "PASSENGER_COMPLAINT_STORAGE_UNAVAILABLE",
              "Canonical complaint service is unavailable.",
            );
          const hook =
            command.score <= 2
              ? this.referralComplaintService!.prepareReferralRatingHook(
                  {
                    orderId,
                    passengerId: owner.drtsPassengerId,
                    tenantId: owner.tenantId,
                  },
                  {
                    score: command.score,
                    comment,
                    contactRequested: command.contactRequested,
                  },
                )
              : null;
          const next: OwnedOrderRecord = {
            ...order,
            updatedAt: new Date().toISOString(),
            referralPassengerLifecycle: {
              ...order.referralPassengerLifecycle,
              rating: {
                orderId,
                score: command.score,
                tags,
                ...(comment ? { comment } : {}),
                ...(command.idempotencyKey
                  ? { idempotencyKey: command.idempotencyKey }
                  : {}),
                submittedAt: new Date().toISOString(),
                policyVersion: "referral_rating_v1",
                contactRequested: command.contactRequested,
                complaintCaseNo: hook?.caseNo ?? null,
                createdTimelineId: hook?.createdTimelineId ?? null,
              },
            },
          };
          await hook?.execute(tx);
          await this.ownedMobilityRepository!.persistOrderWorkflow(tx, {
            orders: [next],
          });
          return next;
        },
      );
    } catch (error) {
      if (error instanceof ApiRequestError && error.getStatus() < 500)
        throw error;
      const recovered =
        await this.ownedMobilityRepository!.findOrderById(orderId);
      if (!recovered) throw error;
      verify(recovered);
      if (!match(recovered)) throw error;
      committed = recovered;
    }
    const rating = committed.referralPassengerLifecycle!.rating!;
    if (rating.policyVersion === "referral_rating_v1" && rating.score <= 2) {
      if (!this.referralComplaintService)
        throw new ApiRequestError(
          503,
          "PASSENGER_COMPLAINT_STORAGE_UNAVAILABLE",
          "Case readback unavailable.",
        );
      await this.referralComplaintService.publishReferralRatingCase({
        caseNo: rating.complaintCaseNo!,
        createdTimelineId: rating.createdTimelineId!,
        orderId,
        passengerId: owner.drtsPassengerId,
        tenantId: owner.tenantId,
      });
    }
    this.orders = [
      committed,
      ...this.orders.filter((o) => o.orderId !== orderId),
    ];
    return this.referralRatingResult(committed)!;
  }

  private normalizeReferralComplaint(
    orderId: string,
    command: SubmitReferralPassengerComplaintCommand,
  ): SubmitReferralPassengerComplaintCommand {
    const validText = (value: unknown, max: number): value is string =>
      typeof value === "string" &&
      Boolean(value.trim()) &&
      Array.from(value.trim()).length <= max;
    if (
      !command ||
      command.orderId !== orderId ||
      !["service", "fare", "lost_item"].includes(command.category) ||
      !validText(command.content, 2000) ||
      typeof command.contactRequested !== "boolean" ||
      !validText(command.idempotencyKey, 255) ||
      (command.category === "lost_item"
        ? !validText(command.lostItemDescription, 1000)
        : command.lostItemDescription !== undefined) ||
      Object.keys(command).some(
        (k) =>
          ![
            "orderId",
            "category",
            "content",
            "lostItemDescription",
            "contactRequested",
            "idempotencyKey",
          ].includes(k),
      )
    ) {
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "Invalid referral complaint.",
      );
    }
    return {
      orderId,
      category: command.category,
      content: command.content.trim(),
      contactRequested: command.contactRequested,
      idempotencyKey: command.idempotencyKey.trim(),
      ...(command.lostItemDescription === undefined
        ? {}
        : { lostItemDescription: command.lostItemDescription.trim() }),
    };
  }

  private assertReferralComplaintOwner(
    order: OwnedOrderRecord,
    owner: {
      tenantId: string;
      partnerId: string;
      partnerProgramId: string;
      entrySlug: string;
      drtsPassengerId: string;
    },
  ) {
    if (
      order.tenantId !== owner.tenantId ||
      order.partnerId !== owner.partnerId ||
      order.partnerProgramId !== owner.partnerProgramId ||
      order.partnerEntrySlug !== owner.entrySlug ||
      order.passenger?.passengerId !== owner.drtsPassengerId
    ) {
      throw new ApiRequestError(
        403,
        "PARTNER_SCOPE_MISMATCH",
        "Complaint belongs to another referral passenger.",
      );
    }
  }

  async submitReferralPassengerComplaint(
    orderId: string,
    input: SubmitReferralPassengerComplaintCommand,
    identity?: BootstrapRequestIdentity | null,
  ) {
    const { owner } = await this.referralAuthority(identity);
    const command = this.normalizeReferralComplaint(orderId, input);
    if (!this.referralComplaintService)
      throw new ApiRequestError(
        503,
        "PASSENGER_COMPLAINT_STORAGE_UNAVAILABLE",
        "Complaint service is unavailable.",
      );
    // No optimistic accepted state or catch-and-success: a failed/unknown ACK
    // retains the caller command. A later identical retry reads committed linkage.
    const submitted = await this.ownedMobilityRepository!.withTransaction(
      async (tx) => {
        const current = await this.ownedMobilityRepository!.findOrderForUpdate(
          tx,
          orderId,
        );
        if (!current)
          throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order not found.");
        const order = current.order;
        this.assertReferralComplaintOwner(order, owner);
        const previous = order.referralPassengerLifecycle?.complaints ?? [];
        const same = previous.find(
          (item) => item.command.idempotencyKey === command.idempotencyKey,
        );
        if (same) {
          if (JSON.stringify(same.command) !== JSON.stringify(command))
            throw new ApiRequestError(
              409,
              "IDEMPOTENCY_PAYLOAD_MISMATCH",
              "The original complaint command has different content.",
            );
          return same;
        }
        const hook =
          this.referralComplaintService!.prepareReferralComplaintHook(
            orderId,
            command,
          );
        const record: ReferralPassengerComplaintSubmission = {
          caseNo: hook.caseNo,
          createdTimelineId: hook.createdTimelineId,
          command,
          submittedAt: new Date().toISOString(),
        };
        const next: OwnedOrderRecord = {
          ...order,
          referralPassengerLifecycle: {
            ...order.referralPassengerLifecycle,
            complaints: [...previous, record],
          },
        };
        await hook.execute(tx);
        await this.ownedMobilityRepository!.persistOrderWorkflow(tx, {
          orders: [next],
        });
        return record;
      },
    );
    return this.referralComplaintService.publishReferralComplaintCase(
      {
        orderId,
        passengerId: owner.drtsPassengerId,
        tenantId: owner.tenantId,
      },
      submitted,
    );
  }

  async listReferralPassengerComplaints(
    orderId: string,
    identity?: BootstrapRequestIdentity | null,
  ) {
    const { owner } = await this.referralAuthority(identity);
    const order = await this.ownedMobilityRepository!.findOrderById(orderId);
    if (!order)
      throw new ApiRequestError(404, "ORDER_NOT_FOUND", "Order not found.");
    this.assertReferralComplaintOwner(order, owner);
    if (!this.referralComplaintService)
      throw new ApiRequestError(
        503,
        "PASSENGER_COMPLAINT_STORAGE_UNAVAILABLE",
        "Complaint service is unavailable.",
      );
    const items = await Promise.all(
      (order.referralPassengerLifecycle?.complaints ?? []).map((record) =>
        this.referralComplaintService!.readReferralComplaintCase(
          orderId,
          record,
        ),
      ),
    );
    return {
      orderId,
      items: items.sort(
        (a, b) =>
          b.submittedAt.localeCompare(a.submittedAt) ||
          a.caseNo.localeCompare(b.caseNo),
      ),
    };
  }

  async getReferralPassengerComplaint(
    orderId: string,
    caseNo: string,
    identity?: BootstrapRequestIdentity | null,
  ) {
    const { items } = await this.listReferralPassengerComplaints(
      orderId,
      identity,
    );
    const found = items.find((item) => item.caseNo === caseNo);
    if (!found)
      throw new ApiRequestError(
        404,
        "COMPLAINT_NOT_FOUND",
        "Complaint not found for this order.",
      );
    return found;
  }

  private cloneOrder(order: OwnedOrderRecord): OwnedOrderRecord {
    const complianceGates = this.listComplianceGatesForOrder(order);
    const queueState = this.resolveDispatchQueueState(order, complianceGates);
    return {
      ...order,
      ...(order.partnerBookingDetails
        ? {
            partnerBookingDetails: structuredClone(order.partnerBookingDetails),
          }
        : {}),
      ...(order.serviceSelection
        ? { serviceSelection: { ...order.serviceSelection } }
        : {}),
      ...(order.bookingQualification
        ? { bookingQualification: structuredClone(order.bookingQualification) }
        : {}),
      ...(order.bookingRequirements
        ? { bookingRequirements: structuredClone(order.bookingRequirements) }
        : {}),
      ...(order.routeHistory
        ? { routeHistory: structuredClone(order.routeHistory) }
        : {}),
      pickup: { ...order.pickup },
      dropoff: { ...order.dropoff },
      passenger: { ...order.passenger },
      bookedBy: order.bookedBy ? { ...order.bookedBy } : null,
      onsiteContact: order.onsiteContact ? { ...order.onsiteContact } : null,
      etaSnapshot: order.etaSnapshot ? { ...order.etaSnapshot } : null,
      quotedFare: order.quotedFare ? { ...order.quotedFare } : null,
      quotedFareSource: order.quotedFareSource,
      quotedFareRuleVersion: order.quotedFareRuleVersion,
      manualFareOverride: order.manualFareOverride
        ? { ...order.manualFareOverride }
        : null,
      exceptionHold: order.exceptionHold
        ? this.cloneExceptionHoldRecord(order.exceptionHold)
        : null,
      proofRequirements: { ...order.proofRequirements },
      approvalState: order.approvalState,
      approvalRequestIds: [...order.approvalRequestIds],
      complianceGates,
      complianceFlags: [...order.complianceFlags],
      ...(order.spatialAudit !== undefined
        ? {
            spatialAudit: order.spatialAudit
              ? this.cloneSpatialAuditSnapshot(order.spatialAudit)
              : null,
          }
        : {}),
      mapFallbackReview: order.mapFallbackReview
        ? { ...order.mapFallbackReview }
        : null,
      queueFamily: queueState.queueFamily,
      queueEntryReason: queueState.queueEntryReason,
      noSupplyEscalation: order.noSupplyEscalation
        ? { ...order.noSupplyEscalation }
        : null,
      dispatchTimeout: order.dispatchTimeout
        ? { ...order.dispatchTimeout }
        : null,
      referralPassengerLifecycle: order.referralPassengerLifecycle
        ? {
            ...order.referralPassengerLifecycle,
            ...(order.referralPassengerLifecycle.rating
              ? {
                  rating: {
                    ...order.referralPassengerLifecycle.rating,
                    tags: [...order.referralPassengerLifecycle.rating.tags],
                  },
                }
              : {}),
          }
        : null,
    };
  }

  private resolveDispatchQueueState(
    order: OwnedOrderRecord,
    complianceGates = this.listComplianceGatesForOrder(order),
  ): {
    queueFamily: DispatchQueueFamily | null;
    queueEntryReason: DispatchQueueEntryReason | null;
  } {
    const now = new Date().toISOString();
    const dispatchReviewRequired = complianceGates.some((gate) =>
      gate.impacts.some(
        (impact) =>
          impact.stage === "dispatch" && impact.effect === "review_required",
      ),
    );

    if (
      order.status === "exception_hold" ||
      order.reservationHoldStatus === "exception_hold"
    ) {
      return {
        queueFamily: "exception_hold_queue",
        queueEntryReason:
          order.exceptionHold?.reasonCode === "confirmation_window_expired"
            ? "exception_hold_confirmation_window_expired"
            : order.exceptionHold?.reasonCode === "driver_rejected_in_window"
              ? "exception_hold_driver_rejected_in_window"
              : order.exceptionHold?.reasonCode === "manual_escalation"
                ? "exception_hold_manual_escalation"
                : "exception_hold_no_eligible_supply",
      };
    }

    if (dispatchReviewRequired) {
      return {
        queueFamily: "manual_review_queue",
        queueEntryReason: "dispatch_manual_review_required",
      };
    }

    if (
      order.status === "recording_pending" ||
      order.complianceFlags.includes("recording_pending") ||
      order.complianceFlags.includes("recording_missing")
    ) {
      return {
        queueFamily: "recording_gate_queue",
        queueEntryReason: "recording_missing_for_dispatch",
      };
    }

    if (order.status === "dispatch_timeout") {
      return {
        queueFamily: "redispatch_priority_queue",
        queueEntryReason: "dispatch_timeout_retry",
      };
    }

    if (order.status === "delayed_queue") {
      return {
        queueFamily: "delayed_retry_queue",
        queueEntryReason: "no_supply_delayed_retry",
      };
    }

    if (order.status === "no_supply") {
      return {
        queueFamily: "manual_review_queue",
        queueEntryReason: "no_supply_escalated_to_ops",
      };
    }

    if (
      order.status === "redispatch_required" ||
      order.reservationHoldStatus === "redispatch_queue"
    ) {
      return {
        queueFamily: "redispatch_priority_queue",
        queueEntryReason: "redispatch_retry_required",
      };
    }

    // Both approved and approval-exempt reservations stay in "created".
    // Opening the confirmation window changes only their queue projection.
    const eligibleEnterpriseBooking =
      order.status === "created" &&
      order.businessDispatchSubtype === "enterprise_dispatch" &&
      Boolean(order.bookingId) &&
      (order.approvalState === "approved" ||
        order.approvalState === "not_required") &&
      !complianceGates.some((gate) =>
        gate.impacts.some(
          (impact) =>
            impact.stage === "dispatch" && impact.effect === "blocked",
        ),
      );
    if (
      order.dispatchSemantics === "reservation" &&
      (order.status === "ready_for_dispatch" || eligibleEnterpriseBooking) &&
      order.reservationHoldStatus === "requested" &&
      this.isWithinConfirmationWindow(order, now)
    ) {
      return {
        queueFamily: "reservation_confirmation_queue",
        queueEntryReason: "reservation_confirmation_window_open",
      };
    }

    if (order.status === "ready_for_dispatch") {
      return {
        queueFamily: "realtime_ready_queue",
        queueEntryReason: "realtime_ready_for_dispatch",
      };
    }

    return {
      queueFamily: null,
      queueEntryReason: null,
    };
  }

  private cloneTaskWithDetachedActualFare(
    task: DriverTaskRecord,
  ): DriverTaskRecord {
    // The task-event service shallow-spreads additive fields. Detach captured
    // facts at completion producers without changing its unrelated clone policy.
    return {
      ...task,
      ...(task.actualFareBreakdown
        ? { actualFareBreakdown: { ...task.actualFareBreakdown } }
        : {}),
    };
  }

  private cloneTask(
    task: DriverTaskRecord,
    authoritativeOrder?: OwnedOrderRecord | null,
  ): DriverTaskRecord {
    const order =
      authoritativeOrder === undefined
        ? this.orders.find(
            (candidateOrder) => candidateOrder.orderId === task.orderId,
          )
        : authoritativeOrder;
    return {
      ...this.cloneTaskWithDetachedActualFare(task),
      ...(task.waypoints
        ? { waypoints: task.waypoints.map((point) => ({ ...point })) }
        : {}),
      ...(task.routeHistory
        ? { routeHistory: structuredClone(task.routeHistory) }
        : {}),
      ...(task.serviceSelection
        ? { serviceSelection: { ...task.serviceSelection } }
        : {}),
      ...(task.bookingQualification
        ? { bookingQualification: structuredClone(task.bookingQualification) }
        : {}),
      ...(task.bookingRequirements
        ? { bookingRequirements: structuredClone(task.bookingRequirements) }
        : {}),
      fare: task.fare ? { ...task.fare } : null,
      proof: task.proof
        ? {
            photos: [...task.proof.photos],
            signatureId: task.proof.signatureId ?? null,
            expenseItems: [...(task.proof.expenseItems ?? [])],
          }
        : null,
      complianceGates: order
        ? this.listComplianceGatesForOrder(order, task)
        : [],
    };
  }

  private createExceptionHoldRecord(
    reasonCode: ExceptionHoldReasonCode,
    dispatchJobId: string | null,
    raisedAt: string,
    criteria: {
      isReservation: boolean;
      isWithinConfirmationWindow: boolean;
      hasEligibleSupply: boolean;
      reasonCode: ExceptionHoldReasonCode;
    },
  ): ExceptionHoldRecord {
    return {
      reasonCode,
      dispatchJobId,
      raisedAt,
      criteria: { ...criteria },
      overrideAllowed: true,
      overrideActors: ["ops_user", "platform_admin"],
      resolution: null,
      overrideRequest: null,
    };
  }

  private cloneOverrideRequestRecord(
    record: OverrideRequestRecord,
  ): OverrideRequestRecord {
    return {
      ...record,
      requestedBy: { ...record.requestedBy },
      approval: record.approval ? { ...record.approval } : null,
      rejection: record.rejection ? { ...record.rejection } : null,
    };
  }

  private cloneExceptionHoldRecord(
    record: ExceptionHoldRecord,
  ): ExceptionHoldRecord {
    return {
      ...record,
      criteria: { ...record.criteria },
      overrideActors: [...record.overrideActors],
      resolution: record.resolution
        ? {
            ...record.resolution,
            downstreamReviewerLabels: [
              ...record.resolution.downstreamReviewerLabels,
            ],
            downstreamStages: [...record.resolution.downstreamStages],
          }
        : null,
      overrideRequest: record.overrideRequest
        ? this.cloneOverrideRequestRecord(record.overrideRequest)
        : null,
    };
  }

  private listDownstreamReviewDuties(order: OwnedOrderRecord) {
    const labels = new Set<string>();
    const stages = new Set<"dispatch" | "completion" | "settlement">();

    this.listComplianceGatesForOrder(order).forEach((gate) => {
      if (gate.state === "clear") {
        return;
      }
      if (gate.reviewerLabel) {
        labels.add(gate.reviewerLabel);
      }
      gate.impacts.forEach((impact) => {
        if (impact.effect !== "clear") {
          stages.add(impact.stage);
        }
      });
    });

    return {
      labels: [...labels],
      stages: [...stages],
    };
  }
}
