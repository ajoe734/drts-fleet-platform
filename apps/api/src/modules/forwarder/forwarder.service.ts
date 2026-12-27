import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import {
  forwardRef,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import {
  FORWARDER_ROUTING_SERVICE_BUCKETS,
  PLATFORM_CODE_REGISTRY,
} from "@drts/contracts";

import type {
  AdapterHealthRecord,
  AuditLogRecord,
  BroadcastForwardedOrderCommand,
  DriverTaskAction,
  DriverTaskRecord,
  CompleteForwarderReconciliationCommand,
  EngageForwarderManualFallbackCommand,
  ForwardedDriverActionOutcome,
  ForwardedDriverActionResponse,
  ForwardedOrderAcceptRelayClaim,
  ForwardedOrderDriverActionAuditBinding,
  ForwardedOrderRecord,
  ForwardedOrderStatus,
  ForwardedOrderFinanceContext,
  ForwarderSyncErrorRecord,
  IngestExternalOrderCommand,
  OwnedOrderRecord,
  PlatformCode,
  PlatformPresenceRecord,
  ReconciliationJobRecord,
  ReportForwarderSyncFailureCommand,
  RelayDriverAcceptCommand,
  SyncForwardedOrderStatusCommand,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import { ApiRequestError } from "../../common/api-envelope";
import type { DatabaseService } from "../../common/db";
import { generateDeterministicUuid } from "../../common/durable-identity";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import { buildTaskAvailableActions } from "../incident/driver-ops-instruction";
import { OwnedMobilityService } from "../owned-mobility/owned-mobility.service";
import { RegulatoryRegistryService } from "../regulatory-registry/regulatory-registry.service";
import { VehicleEligibilityService } from "../vehicle-eligibility/vehicle-eligibility.service";
import {
  FORWARDER_ADAPTERS,
  type ForwarderAdapterHealthSnapshot,
  type ForwarderAdapterInterface,
} from "./forwarder-adapter.interface";
import {
  blocksOwnedAcceptance,
  FORWARDER_PLATFORM_OUTCOMES,
  ForwardedOrderWriteConflictError,
  ForwarderRepository,
  resolveEffectiveForwardedOfferEpoch,
  resolveForwardedRoundConfirmationState,
  resolveRecordedForwardedPlatformOutcome,
  type ForwardedRoundConfirmationState,
  type PersistForwarderChanges,
} from "./forwarder.repository";
import {
  lockAndCheckOwnedTrip,
  lockDriverAcceptance,
} from "../driver-settings/driver-acceptance-lock";
import {
  ForwarderUrgentPushDispatcher,
  type ForwardedOrderPush,
} from "./forwarder-urgent-push.dispatcher";
import { GRAB_TAIWAN_PLATFORM_CODE } from "./grab-taiwan.adapter";
import { FORWARDER_SANDBOX_PLATFORM_CODE } from "./sandbox.fixtures";

type ForwarderSyncStatus =
  | "confirmed_by_platform"
  | "completed"
  | "lost_race"
  | "cancelled_by_platform";

type ForwarderCommandWithOfferEpoch<T> = T & {
  expectedOfferEpoch?: number;
  expectedUpdatedAt?: string;
  expectedReconciliationJobId?: string;
};

const FORWARDER_SYNC_STATUS_MAP: Record<
  ForwarderSyncStatus,
  ForwardedOrderRecord["status"]
> = {
  confirmed_by_platform: "confirmed_by_platform",
  completed: "completed_synced",
  lost_race: "lost_race",
  cancelled_by_platform: "cancelled_by_platform",
};

const PLATFORM_OUTCOMES: ReadonlySet<unknown> = FORWARDER_PLATFORM_OUTCOMES;

interface ForwardedPreBroadcastEventDescriptor {
  nativeStatus: string;
  requestId: string | null;
  providerSequence: number | null;
  providerOccurredAtKey: string | null;
  providerEventRef: string | null;
}

interface ForwardedCommittedEventDescriptor {
  source: "sync" | "reconciliation";
  offerEpoch: number;
  previousOfferEpoch?: number;
  nativeStatus: string;
  outcome: ForwardedOrderStatus;
  previousUpdatedAt: string;
  acceptedPreviousUpdatedAts?: string[];
  committedUpdatedAt: string;
  requestId: string | null;
  providerSequence: number | null;
  providerOccurredAtKey: string | null;
  providerEventRef: string | null;
  payloadFingerprint: string;
  reconciliationJobId: string | null;
  acceptedReconciliationJobIds?: string[];
  mismatchCount?: number | null;
  notes?: string | null;
}

interface ForwardedFailedCommandRetryContext {
  kind: "lost_commit_ack" | "rollback_fallback";
  context: "sync_forwarded_order_status" | "complete_forwarder_reconciliation";
  offerEpoch: number;
  previousUpdatedAt: string;
  acceptedPreviousUpdatedAts?: string[];
  committedDraftUpdatedAt: string | null;
  failedAt: string;
  previousReconciliationJobId: string | null;
  failureReconciliationJobId: string | null;
  acceptedReconciliationJobIds?: string[];
  priorOutcomeBeforeCommand: ForwardedOrderStatus | null;
  nativeStatus: string;
  outcome: ForwardedOrderStatus;
  requestId: string | null;
  acceptedRequestIds?: string[];
  providerSequence: number | null;
  providerOccurredAtKey: string | null;
  providerEventRef: string | null;
  payloadFingerprint: string;
  mismatchCount?: number | null;
  notes?: string | null;
}

interface FailedCommandAttemptMeta {
  context: "sync_forwarded_order_status" | "complete_forwarder_reconciliation";
  command:
    | SyncForwardedOrderStatusCommand
    | CompleteForwarderReconciliationCommand;
  requestId?: string | undefined;
  nextStatus: ForwardedOrderStatus;
  expectedOfferEpoch?: number | undefined;
  expectedUpdatedAt?: string | undefined;
  expectedReconciliationJobId?: string | undefined;
  durableBaseline?: ForwardedOrderRecord | undefined;
}

interface ForwardedCompletedReconciliationRequest {
  requestId: string;
  reconciliationJobId: string;
  offerEpoch: number;
}

interface ForwardedNativeEventOrderState {
  offerEpoch: number;
  outcome: ForwardedOrderStatus;
  maxSequence: number | null;
  maxOccurredAtKey: string | null;
  latestEventRef: string | null;
  seenEventRefs: string[];
  latestSyncRequestKey?: string | null;
  seenSyncRequestKeys?: string[];
  preBroadcastEvent?: ForwardedPreBroadcastEventDescriptor | null;
  latestCommittedEvent?: ForwardedCommittedEventDescriptor | null;
  confirmationDecision?: "local" | "non_local" | null;
  confirmedLocalDriverId?: string | null;
}

type ForwardedOrderRecordWithNativeOrder = ForwardedOrderRecord & {
  nativeEventOrderState?: ForwardedNativeEventOrderState | null;
  completedReconciliationRequests?: ForwardedCompletedReconciliationRequest[];
  reconciliationJobHistory?: ReconciliationJobRecord[] | undefined;
};

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableJsonValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        out[key] = stableJsonValue(entry);
      }
    }
    return out;
  }
  return value;
}

function stableSerializePayload(
  payload: Record<string, unknown> | undefined,
): string {
  return JSON.stringify(stableJsonValue(payload ?? {}));
}

function buildSyncRequestKey(
  requestId: string | undefined,
  nativeStatus: string,
  payload: Record<string, unknown> | undefined,
): string | null {
  const normalized = requestId?.trim() || null;
  return normalized
    ? JSON.stringify([
        normalized,
        nativeStatus,
        stableSerializePayload(payload),
      ])
    : null;
}

function parseNativeSequence(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function parseNativeTimeKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(
    value,
  );
  if (!match) return null;
  const seconds = Date.parse(match[1] + "Z");
  if (
    !Number.isFinite(seconds) ||
    new Date(seconds).toISOString().slice(0, 19) !== match[1]
  ) {
    return null;
  }
  return match[1] + "." + (match[2] ?? "").padEnd(9, "0");
}

function parseNativeEventRef(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

const DEFAULT_FORWARDED_ORDER_FINANCE_CONTEXT: ForwardedOrderFinanceContext = {
  fareAuthority: "external_platform",
  settlementAuthority: "external_platform",
  driverPayoutAuthority: "external_platform",
  localLedgerMode: "shadow_only",
};

const DRTS_PLATFORM_DISPLAY_NAME = "DRTS";

const DRIVER_TASK_VIEW_PRIORITY: Record<
  UnifiedDriverTaskView["driverActionState"],
  number
> = {
  action_required: 0,
  blocked: 1,
  awaiting_platform: 2,
  in_progress: 3,
  read_only: 4,
  completed: 5,
};

export type ForwarderPlatformPresenceProvider = (
  driverId: string,
  platformCode: PlatformCode,
  options?: {
    executor?: Pick<DatabaseService, "query">;
    lock?: boolean;
  },
) => Promise<PlatformPresenceRecord | null> | PlatformPresenceRecord | null;

export type ForwarderPlatformPresenceSyncSnapshotProvider = (
  driverId: string,
  platformCode: PlatformCode,
) => PlatformPresenceRecord | null | undefined;

@Injectable()
export class ForwarderService implements OnModuleInit {
  private readonly logger = new Logger(ForwarderService.name);

  private forwardedOrders: ForwardedOrderRecord[] = [];

  private adapterHealth: AdapterHealthRecord[] = [];

  // Per-mirror-identity mutation queue: guarantees the "read canonical,
  // build draft, await durable ACK, commit" critical section for any given
  // order (or pre-creation platformCode/externalOrderId identity) never
  // interleaves with another command's critical section for the same
  // identity. This is what makes a late-resolving command observe (and
  // defer to) a command that already committed while it was in flight,
  // instead of both mutating the same shared object out of order. Never
  // held across an external adapter call — only around the local
  // mutate+persist+commit section.
  private readonly orderLocks = new Map<string, Promise<void>>();

  private readonly activeOrderLockCount = new Map<string, number>();

  private readonly orderOfferEpochs = new Map<string, number>();

  // Identifies THIS service process instance when claiming the right to
  // call the platform adapter's accept endpoint (`claimAcceptRelay`), so a
  // losing instance can tell its own earlier claim apart from a different
  // instance's live claim even when both share the same client requestId
  // (e.g. a retried request landing on a different pod).
  private readonly instanceId = randomUUID();

  private readonly inFlightDriverAcceptRelays = new Map<
    string,
    {
      offerEpoch: number;
      requestId: string;
      promise: Promise<{
        status: ForwardedOrderStatus;
        acceptedDriverId: string | null;
      }>;
    }
  >();
  private readonly offerEpochCapture = new AsyncLocalStorage<{
    offerEpoch: number | undefined;
    captured: boolean;
  }>();

  private readonly orderAcceptRequestIds = new Map<
    string,
    {
      offerEpoch: number;
      driverId: string;
      requestId: string;
    }
  >();

  private readonly orderAcceptRequestIdsByEpoch = new Map<string, string>();

  private readonly driverActionAudits = new Map<
    string,
    {
      auditId: string;
      requestId: string;
      actionName: string;
      driverId: string;
      offerEpoch: number;
      actorType?: AuditLogRecord["actorType"];
      tenantId?: string | null;
      createdAt?: string;
    }
  >();

  private platformPresenceProvider?: ForwarderPlatformPresenceProvider;

  private platformPresenceSyncSnapshotProvider?:
    | ForwarderPlatformPresenceSyncSnapshotProvider
    | undefined;

  constructor(
    private readonly regulatoryRegistryService: RegulatoryRegistryService,
    private readonly auditNotificationService: AuditNotificationService,
    @Optional()
    @Inject(FORWARDER_ADAPTERS)
    private readonly adapters: readonly ForwarderAdapterInterface[] = [],
    @Optional() private readonly forwarderRepository?: ForwarderRepository,
    @Optional()
    @Inject(forwardRef(() => OwnedMobilityService))
    private readonly ownedMobilityService?: OwnedMobilityService,
    // NOTE(integration 20260605): appended LAST (@Optional) to preserve the
    // original positional order for unit-test harnesses; e2e-svc-013 had
    // inserted it at position 2, shifting auditNotificationService/adapters.
    @Optional()
    private readonly vehicleEligibilityService?:
      | VehicleEligibilityService
      | undefined,
    @Optional()
    private readonly platformPresenceService?: {
      getDriverPlatformPresenceForForwarder?: ForwarderPlatformPresenceProvider;
      getDriverPlatformPresenceSnapshotSync?: ForwarderPlatformPresenceSyncSnapshotProvider;
    },
    @Optional()
    private readonly urgentPushDispatcher?: ForwarderUrgentPushDispatcher,
  ) {}

  private ownedTripReader?: Pick<OwnedMobilityService, "hasOccupiedOwnedTask">;

  registerOwnedTripReader(
    reader: Pick<OwnedMobilityService, "hasOccupiedOwnedTask">,
  ) {
    this.ownedTripReader = reader;
  }

  hasForwardedAcceptance(driverId: string) {
    return this.forwardedOrders.some((order) =>
      blocksOwnedAcceptance(order, driverId),
    );
  }

  private assertNoOwnedTrip(
    driverId: string,
    occupied: boolean = (
      this.ownedMobilityService ?? this.ownedTripReader
    )?.hasOccupiedOwnedTask?.(driverId) ?? false,
  ) {
    if (occupied)
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "DRIVER_ALREADY_ACCEPTED",
        "Driver already accepted an owned trip.",
        { driverId },
      );
  }

  registerPlatformPresenceProvider(
    provider: ForwarderPlatformPresenceProvider,
  ): void {
    this.platformPresenceProvider = provider;
    this.platformPresenceSyncSnapshotProvider = undefined;
  }

  registerPlatformPresenceSyncSnapshotProvider(
    provider: ForwarderPlatformPresenceSyncSnapshotProvider,
  ): void {
    this.platformPresenceSyncSnapshotProvider = provider;
  }

  getDriverPlatformPresenceSnapshotSync(
    driverId: string,
    platformCode: PlatformCode,
  ): PlatformPresenceRecord | null | undefined {
    if (this.platformPresenceSyncSnapshotProvider) {
      return this.platformPresenceSyncSnapshotProvider(driverId, platformCode);
    }
    if (
      typeof this.platformPresenceService
        ?.getDriverPlatformPresenceSnapshotSync === "function"
    ) {
      return this.platformPresenceService.getDriverPlatformPresenceSnapshotSync(
        driverId,
        platformCode,
      );
    }
    return undefined;
  }

  getDriverPlatformPresence(
    driverId: string,
    platformCode: PlatformCode,
    options?: {
      executor?: Pick<DatabaseService, "query">;
      lock?: boolean;
    },
  ): Promise<PlatformPresenceRecord | null> | PlatformPresenceRecord | null {
    if (this.platformPresenceProvider) {
      return this.platformPresenceProvider(driverId, platformCode, options);
    }
    if (
      typeof this.platformPresenceService
        ?.getDriverPlatformPresenceForForwarder === "function"
    ) {
      return this.platformPresenceService.getDriverPlatformPresenceForForwarder(
        driverId,
        platformCode,
        options,
      );
    }
    return null;
  }

  hasPlatformPresenceAuthority(): boolean {
    return Boolean(
      this.platformPresenceProvider ||
      typeof this.platformPresenceService
        ?.getDriverPlatformPresenceForForwarder === "function",
    );
  }

  private resolvePresenceBlockMeta(
    presence: PlatformPresenceRecord | null | undefined,
    platformCode?: PlatformCode | string | null,
    hasPresenceAuthority = this.hasPlatformPresenceAuthority(),
  ): {
    requiresReauth: boolean;
    cannotReceiveOrders: boolean;
    disabledReasonCode: string | undefined;
    blockingReason: string | null;
  } {
    if (!presence) {
      if (
        hasPresenceAuthority &&
        platformCode === FORWARDER_SANDBOX_PLATFORM_CODE
      ) {
        return {
          requiresReauth: false,
          cannotReceiveOrders: true,
          disabledReasonCode: "PLATFORM_ACCOUNT_NOT_BOUND",
          blockingReason: "尚未綁定外部平台帳號，暫無法接受此平台訂單。",
        };
      }
      return {
        requiresReauth: false,
        cannotReceiveOrders: false,
        disabledReasonCode: undefined,
        blockingReason: null,
      };
    }
    const requiresReauth = Boolean(
      presence.bindingState === "reauth_required" || presence.reauthRequired,
    );
    const cannotReceiveOrders = presence.canReceiveOrders === false;
    if (requiresReauth) {
      return {
        requiresReauth: true,
        cannotReceiveOrders: true,
        disabledReasonCode: "PLATFORM_REAUTH_REQUIRED",
        blockingReason: "需重新授權平台後才能繼續操作。",
      };
    }
    if (presence.bindingState === "not_bound") {
      return {
        requiresReauth: false,
        cannotReceiveOrders: true,
        disabledReasonCode: "PLATFORM_ACCOUNT_NOT_BOUND",
        blockingReason: "尚未綁定外部平台帳號，暫無法接受此平台訂單。",
      };
    }
    if (
      presence.bindingState === "bound_offline" ||
      presence.status === "offline"
    ) {
      return {
        requiresReauth: false,
        cannotReceiveOrders: true,
        disabledReasonCode: "PLATFORM_OFFLINE",
        blockingReason: "外部平台目前未上線，暫無法接受此平台訂單。",
      };
    }
    if (cannotReceiveOrders) {
      return {
        requiresReauth: false,
        cannotReceiveOrders: true,
        disabledReasonCode: "PLATFORM_CANNOT_RECEIVE_ORDERS",
        blockingReason: "外部平台目前無法接收此平台訂單。",
      };
    }
    return {
      requiresReauth: false,
      cannotReceiveOrders: false,
      disabledReasonCode: undefined,
      blockingReason: null,
    };
  }

  async onModuleInit() {
    if (!this.forwarderRepository) {
      await this.seedRegisteredAdapters();
      return;
    }

    try {
      const persistedState = await this.forwarderRepository.loadState();
      this.forwardedOrders = persistedState.forwardedOrders.map((order) =>
        this.cloneOrder(order),
      );
      for (const order of this.forwardedOrders) {
        this.ownedMobilityService?.registerForwarderSource(
          order.mirrorOrderId,
          order.platformCode,
        );
        this.hydrateOrderAuditState(order);
      }
      this.adapterHealth = persistedState.adapterHealth.map((adapter) =>
        this.normalizeAdapterHealthRecord(adapter),
      );
    } catch (error) {
      this.forwarderRepository.reportPersistenceFailure(error, "module init");
    }

    await this.seedRegisteredAdapters();
  }

  async ingestExternalOrder(
    command: IngestExternalOrderCommand,
    requestId?: string,
  ) {
    this.assertNonBlank(command.platformCode, "platformCode");
    this.assertNonBlank(command.externalOrderId, "externalOrderId");

    const lockKey = this.ingressLockKey(
      command.platformCode,
      command.externalOrderId,
    );
    return this.withLock(lockKey, async () => {
      const existing = this.forwardedOrders.find(
        (order) =>
          order.platformCode === command.platformCode &&
          order.externalOrderId === command.externalOrderId,
      );
      if (existing) {
        return this.reconcileExistingIngest(existing, requestId);
      }
      return this.createNewForwardedOrder(command, requestId);
    });
  }

  private ingressLockKey(platformCode: PlatformCode, externalOrderId: string) {
    return `ingress:${platformCode}:${externalOrderId}`;
  }

  private async createNewForwardedOrder(
    command: IngestExternalOrderCommand,
    requestId?: string,
  ) {
    const now = new Date().toISOString();
    const forwardedOrder: ForwardedOrderRecord = {
      mirrorOrderId: `FWD-${randomUUID()}`,
      platformCode: command.platformCode,
      externalOrderId: command.externalOrderId,
      orderDomain: "forwarded",
      dispatchSemantics: "forwarder_broadcast",
      status: "received",
      candidateDriverIds: [],
      acceptedDriverId: null,
      lastNativeStatus: null,
      payload: { ...(command.payload ?? {}) },
      authoritativeSnapshot: {
        platformCode: command.platformCode,
        externalOrderId: command.externalOrderId,
        nativeStatus: "received",
        ...(command.payload ?? {}),
      },
      financeContext: this.buildFinanceContext(),
      lastSyncError: null,
      manualFallback: {
        required: false,
        reason: null,
        requestedAt: null,
        requestedBy: null,
        notes: null,
      },
      reconciliationJob: null,
      createdAt: now,
      updatedAt: now,
    };

    const adapterHealth = this.updateAdapterHealth(
      command.platformCode,
      this.buildHealthyAdapterHealthPatch(command.platformCode),
    );
    // Not yet committed into this.forwardedOrders: readers (list/getOrder/
    // driver task views) must not observe this order until the durable ACK
    // below actually lands (persistOrFail only commits on success).
    const committed = await this.persistOrFail(
      forwardedOrder,
      {
        adapterHealth: [{ ...adapterHealth }],
      },
      "ingest_external_order",
      requestId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (locked) => !this.matchesForwardedOrderSnapshot(locked, forwardedOrder),
    );
    this.ownedMobilityService?.registerForwarderSource(
      committed.mirrorOrderId,
      committed.platformCode,
    );
    this.recordAudit(
      {
        actorId: null,
        actorType: "system",
        tenantId: null,
        moduleName: "forwarder",
        actionName: "ingest_external_order",
        resourceType: "forwarded_order",
        resourceId: committed.mirrorOrderId,
        newValuesSummary: {
          platformCode: committed.platformCode,
          externalOrderId: committed.externalOrderId,
          status: committed.status,
        },
      },
      requestId,
    );

    return this.cloneOrder(committed);
  }

  /**
   * Handles a repeat ingress for a platformCode/externalOrderId that already
   * has a cached mirror. A cached record whose last write was durably ACKed
   * is genuinely idempotent and can be returned as-is. But a record whose
   * last write is only an in-memory "uncertain" guess (the prior attempt's
   * own durable ACK never landed) is not confirmed canonical truth yet, so
   * this retry reads back the real persisted row first, and only falls back
   * to re-attempting the same write (same mirrorOrderId/platformCode/
   * externalOrderId/snapshots — never a new mirror identity) if nothing
   * durable exists for this identity yet.
   *
   * Once a mirrorOrderId exists, every other command (native sync, accept,
   * reconciliation, ...) serializes on that mirrorOrderId via `withLock`.
   * The ingress lock alone (keyed by platformCode/externalOrderId) does not
   * exclude those commands, so this reconcile step additionally takes the
   * same mirrorOrderId lock around its own readback-and-decide critical
   * section, and re-reads canonical state after acquiring it — a command
   * that already resolved this order while we were queued for the lock is
   * authoritative and must not be overwritten by a readback that started
   * before it landed.
   */
  private async reconcileExistingIngest(
    existing: ForwardedOrderRecord,
    requestId?: string,
  ) {
    const isUncertain =
      existing.lastSyncError?.code === "FORWARDER_PERSISTENCE_ACK_UNCERTAIN";
    if (!isUncertain || !this.forwarderRepository) {
      return this.cloneOrder(existing);
    }

    return this.withLock(existing.mirrorOrderId, async () => {
      const canonical = this.requireOrder(existing.mirrorOrderId);
      if (
        canonical.lastSyncError?.code !== "FORWARDER_PERSISTENCE_ACK_UNCERTAIN"
      ) {
        // Another command (native sync, a competing retry, reconciliation,
        // ...) already resolved this order while we waited for the lock;
        // that resolution is canonical now.
        return this.cloneOrder(canonical);
      }

      let readback: ForwardedOrderRecord | null = null;
      let readbackFailed = false;
      try {
        readback = await this.forwarderRepository!.findOrderByIdentity(
          canonical.platformCode,
          canonical.externalOrderId,
        );
      } catch (error) {
        readbackFailed = true;
        this.forwarderRepository!.reportPersistenceFailure(
          error,
          "ingest_external_order_readback",
        );
      }

      if (readback) {
        const committed = this.cloneOrder(readback);
        this.commitOrder(committed);
        return this.cloneOrder(committed);
      }

      if (readbackFailed) {
        // A failed readback query is not evidence of absence. Treating it as
        // "nothing durable exists yet" would let this retry overwrite a row
        // we simply failed to see; stay uncertain and let a later retry or
        // reconciliation resolve it instead. Returning the still-uncertain
        // order as a normal value here (instead of throwing) would let the
        // ingress command report a success envelope for a mirror whose last
        // write was never durably ACKed and whose current canonical state we
        // just failed to confirm, so this must propagate as an honest
        // failure — not just carry an uncertain field inside a 200 response.
        throw new ApiRequestError(
          HttpStatus.BAD_GATEWAY,
          "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          "Forwarded order identity could not be read back from canonical storage; manual readback/reconciliation is required before retrying this ingress.",
          {
            orderId: canonical.mirrorOrderId,
            platformCode: canonical.platformCode,
            externalOrderId: canonical.externalOrderId,
            persisted: false,
          },
          true,
        );
      }

      const retryDraft = this.cloneOrder(canonical);
      retryDraft.status = "received";
      retryDraft.lastSyncError = null;
      retryDraft.manualFallback = {
        required: false,
        reason: null,
        requestedAt: null,
        requestedBy: null,
        notes: null,
      };
      retryDraft.reconciliationJob = null;
      retryDraft.updatedAt = new Date().toISOString();

      const adapterHealth = this.updateAdapterHealth(
        retryDraft.platformCode,
        this.buildHealthyAdapterHealthPatch(retryDraft.platformCode),
      );

      const committed = await this.persistOrFail(
        retryDraft,
        {
          adapterHealth: [{ ...adapterHealth }],
        },
        "ingest_external_order_retry",
        requestId,
        undefined,
        undefined,
        undefined,
        canonical,
      );
      this.ownedMobilityService?.registerForwarderSource(
        committed.mirrorOrderId,
        committed.platformCode,
      );
      this.recordAudit(
        {
          actorId: null,
          actorType: "system",
          tenantId: null,
          moduleName: "forwarder",
          actionName: "ingest_external_order_retry",
          resourceType: "forwarded_order",
          resourceId: committed.mirrorOrderId,
          newValuesSummary: {
            platformCode: committed.platformCode,
            externalOrderId: committed.externalOrderId,
            status: committed.status,
          },
        },
        requestId,
      );

      return this.cloneOrder(committed);
    });
  }

  async ingestGrabTaiwanWebhook(
    payload: Record<string, unknown>,
    headers: Record<string, string | string[] | undefined> = {},
    requestId?: string,
  ) {
    this.logger.log("Received stub Grab Taiwan webhook payload.");

    const adapter = this.findAdapter(GRAB_TAIWAN_PLATFORM_CODE);
    if (adapter) {
      await this.verifyIncomingWebhook(adapter, payload, headers);
    }

    return this.ingestExternalOrder(
      {
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        externalOrderId: this.resolveExternalOrderId(payload, requestId),
        payload,
      },
      requestId,
    );
  }

  listOrders() {
    return this.forwardedOrders.map((order) => this.cloneOrder(order));
  }

  getOrder(orderId: string) {
    return this.cloneOrder(this.requireOrder(orderId));
  }

  listDriverTaskViews(driverId: string) {
    this.assertNonBlank(driverId, "driverId");

    const ownedTasks = this.ownedMobilityService?.listDriverTasks() ?? [];
    const ownedOrders = new Map(
      (this.ownedMobilityService?.listOrders() ?? []).map((order) => [
        order.orderId,
        order,
      ]),
    );

    return this.buildDriverTaskViews(driverId, ownedTasks, ownedOrders);
  }

  async listOrdersForRead() {
    await this.refreshForwardedOrdersForRead();
    return this.listOrders();
  }

  async listReconciliationIssuesForRead() {
    await this.refreshForwardedOrdersForRead();
    return this.listReconciliationIssues();
  }

  async listSyncErrorsForRead() {
    await this.refreshForwardedOrdersForRead();
    return this.listSyncErrors();
  }

  async listReconciliationJobsForRead() {
    await this.refreshForwardedOrdersForRead();
    return this.listReconciliationJobs();
  }

  private async refreshForwardedOrdersForRead() {
    if (
      this.isRepositoryReadbackEnabled() &&
      this.forwarderRepository &&
      typeof this.forwarderRepository.loadState === "function"
    ) {
      // A single bulk `loadState()` read reconciles both gaps without one
      // query per order:
      // 1) A locally-known forwarded order -- in ANY status, not only ones
      //    that already LOOK visible to this driver from stale local data --
      //    can have reached a newer/terminal state on another instance
      //    (e.g. `received` -> `broadcasted`, or a reject followed by a
      //    later re-dispatch that restores this driver's candidacy).
      //    Filtering by `isForwardedOrderVisibleToDriver` BEFORE refreshing
      //    permanently excludes an order from ever refreshing again once it
      //    looks locally invisible, even after the canonical record makes it
      //    visible again -- so every known order is reconciled here instead.
      // 2) An order ingested/broadcast by another instance after this
      //    instance's own onModuleInit hydration never reaches this
      //    instance's `forwardedOrders` at all, so (1) above cannot find it
      //    to reconcile. Adopt any such order directly from the canonical
      //    store, mirroring onModuleInit's own hydration.
      const persistedState = await this.forwarderRepository.loadState();
      const persistedByMirrorId = new Map(
        persistedState.forwardedOrders.map((order) => [
          order.mirrorOrderId,
          order,
        ]),
      );
      for (const local of [...this.forwardedOrders]) {
        const persisted = persistedByMirrorId.get(local.mirrorOrderId);
        if (persisted) {
          this.mergePersistedOrderState(local, persisted);
        }
      }
      const knownIds = new Set(
        this.forwardedOrders.map((order) => order.mirrorOrderId),
      );
      for (const persisted of persistedState.forwardedOrders) {
        if (!knownIds.has(persisted.mirrorOrderId)) {
          const cloned = this.cloneOrder(persisted);
          this.commitOrder(cloned);
          this.hydrateOrderAuditState(cloned);
        }
      }
    }
  }

  async listDriverTaskViewsForRead(driverId: string) {
    this.assertNonBlank(driverId, "driverId");
    const ownedTasks = (
      (await this.ownedMobilityService?.listDriverTasksForRead()) ?? []
    ).filter((task) => task.driverId === driverId);
    const ownedOrders = new Map(
      (
        (await this.ownedMobilityService?.listOrdersForRead([
          ...new Set(ownedTasks.map((task) => task.orderId)),
        ])) ?? []
      ).map((order) => [order.orderId, order]),
    );
    await this.refreshForwardedOrdersForRead();
    const presenceByPlatform = new Map<
      PlatformCode,
      PlatformPresenceRecord | null
    >();
    const visibleForwarded = this.forwardedOrders.filter((order) =>
      this.isForwardedOrderVisibleToDriver(order, driverId),
    );
    for (const order of visibleForwarded) {
      if (!presenceByPlatform.has(order.platformCode)) {
        presenceByPlatform.set(
          order.platformCode,
          await this.getDriverPlatformPresence(driverId, order.platformCode),
        );
      }
    }
    return this.buildDriverTaskViews(
      driverId,
      ownedTasks,
      ownedOrders,
      presenceByPlatform,
    );
  }

  private buildDriverTaskViews(
    driverId: string,
    ownedTasks: DriverTaskRecord[],
    ownedOrders: Map<string, OwnedOrderRecord>,
    presenceByPlatform?: Map<PlatformCode, PlatformPresenceRecord | null>,
  ) {
    const forwardedViews = this.forwardedOrders
      .filter((order) => this.isForwardedOrderVisibleToDriver(order, driverId))
      .map((order) =>
        this.mapForwardedOrderToView(
          order,
          presenceByPlatform?.get(order.platformCode) ?? null,
          driverId,
        ),
      );
    const forwardedOrderIds = new Set(
      forwardedViews.map((view) => view.orderId),
    );
    const ownedViews = ownedTasks
      .filter(
        (task) =>
          task.driverId === driverId &&
          !(
            task.sourcePlatform != null &&
            task.sourcePlatform.trim() !== "" &&
            task.sourcePlatform.trim() !== "drts" &&
            forwardedOrderIds.has(task.orderId)
          ),
      )
      .map((task) =>
        this.mapOwnedTaskToView(task, ownedOrders.get(task.orderId) ?? null),
      );

    return [...ownedViews, ...forwardedViews].sort((left, right) =>
      this.compareDriverTaskViews(left, right),
    );
  }

  getDriverTaskView(driverId: string, taskId: string) {
    this.assertNonBlank(driverId, "driverId");

    const ownedTask = this.ownedMobilityService
      ?.listDriverTasks()
      .find((task) => task.taskId === taskId);
    if (ownedTask) {
      if (ownedTask.driverId !== driverId) {
        throw this.driverTaskViewNotFound(taskId);
      }
      const ownedOrder = this.ownedMobilityService
        ?.listOrders()
        .find((order) => order.orderId === ownedTask.orderId);
      return this.mapOwnedTaskToView(ownedTask, ownedOrder ?? null);
    }

    return this.getForwardedDriverTaskView(driverId, taskId);
  }

  async getDriverTaskViewForRead(driverId: string, taskId: string) {
    this.assertNonBlank(driverId, "driverId");
    const captureStore = this.offerEpochCapture.getStore();
    const recordSnapshotEpoch = (epoch: number | undefined) => {
      if (captureStore && !captureStore.captured) {
        captureStore.offerEpoch = epoch;
        captureStore.captured = true;
      }
    };
    const ownedTask =
      await this.ownedMobilityService?.findDriverTaskForRead(taskId);
    if (ownedTask) {
      recordSnapshotEpoch(undefined);
      if (ownedTask.driverId !== driverId)
        throw this.driverTaskViewNotFound(taskId);
      const orders = await this.ownedMobilityService!.listOrdersForRead([
        ownedTask.orderId,
      ]);
      return this.mapOwnedTaskToView(ownedTask, orders[0] ?? null);
    }
    let forwardedOrder = this.forwardedOrders.find(
      (order) => order.mirrorOrderId === taskId,
    );
    if (this.isRepositoryReadbackEnabled()) {
      if (forwardedOrder) {
        forwardedOrder = await this.refreshOrderFromRepository(taskId);
      } else if (
        typeof this.forwarderRepository?.findOrderByMirrorId === "function"
      ) {
        // An order ingested elsewhere since startup is known only by mirror ID.
        const discovered =
          await this.forwarderRepository.findOrderByMirrorId(taskId);
        if (discovered?.mirrorOrderId === taskId) {
          forwardedOrder = this.applyOrderReadback(discovered);
        }
      }
    }
    if (!forwardedOrder) {
      recordSnapshotEpoch(undefined);
      throw this.driverTaskViewNotFound(taskId);
    }
    // Bind this snapshot's round before a competing GET or re-dispatch
    // can change the cache during the presence lookup.
    recordSnapshotEpoch(this.resolveRestoredOfferEpoch(forwardedOrder));
    if (!this.isForwardedOrderVisibleToDriver(forwardedOrder, driverId)) {
      throw this.driverTaskViewNotFound(taskId);
    }
    const presence = await this.getDriverPlatformPresence(
      driverId,
      forwardedOrder.platformCode,
    );
    return this.mapForwardedOrderToView(forwardedOrder, presence, driverId);
  }

  async getDriverTaskViewForReadWithOfferEpoch(
    driverId: string,
    taskId: string,
    options?: { allowViewNotFoundPassthrough?: boolean },
  ): Promise<{
    view: UnifiedDriverTaskView | null;
    offerEpoch: number | undefined;
    viewNotFoundPassthrough?: boolean;
  }> {
    const store = {
      offerEpoch: undefined as number | undefined,
      captured: false,
    };
    return this.offerEpochCapture.run(store, async () => {
      try {
        const view = await this.getDriverTaskViewForRead(driverId, taskId);
        return {
          view,
          offerEpoch: store.offerEpoch,
        };
      } catch (error) {
        if (
          options?.allowViewNotFoundPassthrough &&
          error instanceof ApiRequestError &&
          error.code === "DRIVER_TASK_VIEW_NOT_FOUND"
        ) {
          return {
            view: null,
            offerEpoch: store.offerEpoch,
            viewNotFoundPassthrough: true,
          };
        }
        throw error;
      }
    });
  }

  private getForwardedDriverTaskView(driverId: string, taskId: string) {
    const forwardedOrder = this.forwardedOrders.find(
      (order) => order.mirrorOrderId === taskId,
    );
    if (forwardedOrder) {
      if (!this.isForwardedOrderVisibleToDriver(forwardedOrder, driverId)) {
        throw this.driverTaskViewNotFound(taskId);
      }
      return this.mapForwardedOrderToView(forwardedOrder, undefined, driverId);
    }

    throw this.driverTaskViewNotFound(taskId);
  }

  private driverTaskViewNotFound(taskId: string) {
    return new ApiRequestError(
      HttpStatus.NOT_FOUND,
      "DRIVER_TASK_VIEW_NOT_FOUND",
      "Driver task view was not found.",
      { taskId },
    );
  }

  private isForwardedOrderVisibleToDriver(
    order: ForwardedOrderRecord,
    driverId: string,
  ): boolean {
    const effectiveEpoch = this.resolveRestoredOfferEpoch(order);
    switch (order.status) {
      case "received":
        return false;
      case "broadcasted":
        return order.candidateDriverIds.includes(driverId);
      case "lost_race":
      case "cancelled_by_platform":
        // A competing driver whose accept was sent also learns the outcome.
        return order.acceptedDriverId !== null
          ? order.acceptedDriverId === driverId ||
              this.hasDispatchedAcceptRelayClaimForEpoch(
                order,
                driverId,
                effectiveEpoch,
              )
          : order.candidateDriverIds.includes(driverId);
      case "sync_failed": {
        if (order.acceptedDriverId === driverId) {
          return true;
        }
        if (order.acceptedDriverId !== null) {
          return false;
        }
        if (
          this.resolveRoundConfirmationState(order, effectiveEpoch).state ===
          "confirmed_non_local"
        ) {
          return false;
        }
        return this.hasDispatchedAcceptRelayClaimForEpoch(
          order,
          driverId,
          effectiveEpoch,
        );
      }
      case "accept_pending":
      case "confirmed_by_platform":
      case "completed_synced":
        return order.acceptedDriverId === driverId;
      default:
        return false;
    }
  }

  async acceptForwardedOrder(
    taskId: string,
    driverId: string,
    requestId?: string,
    expectedOfferEpoch?: number,
  ): Promise<ForwardedDriverActionResponse> {
    this.assertNonBlank(driverId, "driverId");

    let forwardedOrder = this.isRepositoryReadbackEnabled()
      ? await this.refreshOrderFromRepository(taskId)
      : this.requireOrder(taskId);
    const initialOfferEpoch =
      expectedOfferEpoch ?? this.orderOfferEpochs.get(taskId) ?? 0;
    if (expectedOfferEpoch !== undefined) {
      this.assertOfferEpochMatchesOrThrow(
        forwardedOrder,
        driverId,
        expectedOfferEpoch,
      );
    }
    if (!this.isForwardedOrderVisibleToDriver(forwardedOrder, driverId)) {
      throw this.driverTaskViewNotFound(taskId);
    }

    // Either read can see the order row before the relay's entire batch
    // settles. Join outside the order lock, then re-read just as the writer does.
    const relay =
      forwardedOrder.status === "broadcasted"
        ? this.relayDriverAcceptForOffer(
            "driver_accept",
            taskId,
            { driverId },
            requestId,
            initialOfferEpoch,
          )
        : this.findInFlightAccept(forwardedOrder, driverId, initialOfferEpoch);
    if (relay) {
      try {
        await relay;
      } catch (error) {
        if (
          error instanceof ApiRequestError &&
          (error.code === "FORWARDED_OFFER_SUPERSEDED" ||
            error.code === "DRIVER_TASK_VIEW_NOT_FOUND" ||
            error.code === "MATCHING_SUPPRESSED" ||
            error.code === "ACTION_NOT_AUTHORIZED")
        ) {
          throw error;
        }
        forwardedOrder = this.isRepositoryReadbackEnabled()
          ? await this.refreshOrderFromRepository(taskId)
          : this.requireOrder(taskId);
        this.assertOfferEpochMatchesOrThrow(
          forwardedOrder,
          driverId,
          initialOfferEpoch,
        );
        if (
          forwardedOrder.status === "sync_failed" &&
          (forwardedOrder.acceptedDriverId === driverId ||
            (forwardedOrder.acceptedDriverId === null &&
              this.hasDispatchedAcceptRelayClaimForEpoch(
                forwardedOrder,
                driverId,
                initialOfferEpoch > 0
                  ? initialOfferEpoch
                  : this.resolveRestoredOfferEpoch(forwardedOrder),
              ))) &&
          !this.isPersistenceUncertainError(error)
        ) {
          // A concurrent relay may already have failed and cleared its promise.
          // In that case our conflict carries no ACK details, but the cache does.
          this.assertAcceptMirrorWriteAcknowledged(forwardedOrder);
          return this.buildForwardedDriverActionResponse(
            "accept",
            "sync_failed",
            forwardedOrder,
            driverId,
          );
        }
        throw error;
      }

      // Re-read the canonical order instead of assuming our relay call won:
      // a newer native sync/reconciliation outcome, or a competing accept,
      // may have resolved this order to something other than accept_pending
      // while the relay call above was in flight.
      forwardedOrder = this.isRepositoryReadbackEnabled()
        ? await this.refreshOrderFromRepository(taskId)
        : this.requireOrder(taskId);
      this.assertOfferEpochMatchesOrThrow(
        forwardedOrder,
        driverId,
        initialOfferEpoch,
      );
    }

    const effectiveAcceptEpoch =
      initialOfferEpoch > 0
        ? initialOfferEpoch
        : this.resolveRestoredOfferEpoch(forwardedOrder);
    const hasFailedDispatchedClaim =
      forwardedOrder.status === "sync_failed" &&
      forwardedOrder.acceptedDriverId === null &&
      this.hasDispatchedAcceptRelayClaimForEpoch(
        forwardedOrder,
        driverId,
        effectiveAcceptEpoch,
      );
    if (
      forwardedOrder.acceptedDriverId !== driverId &&
      !hasFailedDispatchedClaim
    ) {
      throw this.driverTaskViewNotFound(taskId);
    }

    this.assertAcceptMirrorWriteAcknowledged(forwardedOrder);
    if (forwardedOrder.status === "accept_pending") {
      // The first read (including a retry) may already be pending. Never
      // let the controller synthesize a receipt for an unbound accept.
      this.assertPendingAcceptReceipt(
        forwardedOrder,
        driverId,
        effectiveAcceptEpoch,
      );
    }
    return this.buildForwardedDriverActionResponse(
      "accept",
      this.resolveForwardedOutcomeFromStatus(forwardedOrder.status),
      forwardedOrder,
      driverId,
    );
  }

  private assertAcceptMirrorWriteAcknowledged(
    order: ForwardedOrderRecord,
  ): void {
    if (this.isMirrorWriteAckUncertain(order)) {
      throw new ApiRequestError(
        HttpStatus.BAD_GATEWAY,
        "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        "Forwarded order mirror state has not been durably acknowledged; manual readback/reconciliation is required before treating this accept as complete.",
        {
          orderId: order.mirrorOrderId,
          persisted: false,
        },
        true,
      );
    }
  }

  private resolveNonBroadcastedRejectResponse(
    order: ForwardedOrderRecord,
    taskId: string,
    driverId: string,
  ): ForwardedDriverActionResponse {
    if (!this.isForwardedOrderVisibleToDriver(order, driverId)) {
      throw this.driverTaskViewNotFound(taskId);
    }
    // Same honesty requirement as the equivalent repeated-accept check
    // in `acceptForwardedOrder`: a cached non-broadcasted status (e.g.
    // sync_failed) is not proof its own write landed. A driver command
    // that lands on this already-resolved order must not report success
    // off a mirror write that was never durably ACKed just because the
    // caller happened to send "reject" instead of "accept" this time.
    if (this.isMirrorWriteAckUncertain(order)) {
      throw new ApiRequestError(
        HttpStatus.BAD_GATEWAY,
        "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        "Forwarded order mirror state has not been durably acknowledged; manual readback/reconciliation is required before treating this reject as complete.",
        {
          orderId: taskId,
          persisted: false,
        },
        true,
      );
    }
    return this.buildForwardedDriverActionResponse(
      "reject",
      this.resolveForwardedOutcomeFromStatus(order.status),
      order,
    );
  }

  private assertRejectDescriptorEnabledOrThrow(
    order: ForwardedOrderRecord,
    presence: PlatformPresenceRecord | null,
    driverId: string,
  ): void {
    const currentView = this.mapForwardedOrderToView(order, presence, driverId);
    const rejectDescriptor = buildTaskAvailableActions(currentView, {
      isSuppressed: false,
      isDriverWriter: true,
    }).find((item) => item.action === "reject");
    if (!rejectDescriptor || !rejectDescriptor.enabled) {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "ACTION_NOT_AUTHORIZED",
        "Reject action is currently disabled for this order.",
        {
          driverId,
          taskId: order.mirrorOrderId,
          action: "reject",
          disabledReasonCode:
            rejectDescriptor?.disabledReasonCode ??
            (this.hasDispatchedAcceptRelayClaim(order, driverId)
              ? "FORWARDED_ACCEPT_ALREADY_DISPATCHED"
              : "ACTION_DISABLED"),
        },
      );
    }
  }

  async rejectForwardedOrder(
    taskId: string,
    driverId: string,
    reason?: string | null,
    requestId?: string,
    expectedOfferEpoch?: number,
  ): Promise<ForwardedDriverActionResponse> {
    this.assertNonBlank(driverId, "driverId");

    return this.withLock(taskId, async () => {
      let canonical = this.isRepositoryReadbackEnabled()
        ? await this.refreshOrderFromRepository(taskId)
        : this.requireOrder(taskId);
      if (expectedOfferEpoch !== undefined) {
        this.assertOfferEpochMatchesOrThrow(
          canonical,
          driverId,
          expectedOfferEpoch,
        );
      }
      if (canonical.status !== "broadcasted") {
        return this.resolveNonBroadcastedRejectResponse(
          canonical,
          taskId,
          driverId,
        );
      }

      if (!canonical.candidateDriverIds.includes(driverId)) {
        throw this.driverTaskViewNotFound(taskId);
      }

      const buildRejectDraft = (sourceOrder: ForwardedOrderRecord) => {
        const draft = this.cloneOrder(sourceOrder);
        draft.candidateDriverIds = draft.candidateDriverIds.filter(
          (candidateDriverId) => candidateDriverId !== driverId,
        );
        draft.updatedAt = this.nextMonotonicUpdatedAt(sourceOrder);
        const effectiveOfferEpoch =
          expectedOfferEpoch ??
          this.orderOfferEpochs.get(taskId) ??
          this.resolveRestoredOfferEpoch(sourceOrder);
        const effectiveRequestId = requestId?.trim() || randomUUID();
        const auditId = this.buildForwardedDriverAuditId({
          actionName: "reject_forwarded_order",
          resourceId: draft.mirrorOrderId,
          driverId,
          offerEpoch: effectiveOfferEpoch,
          requestId: effectiveRequestId,
        });
        draft.offerEpoch = Math.max(draft.offerEpoch ?? 0, effectiveOfferEpoch);
        draft.driverActionAudits = this.upsertPersistedDriverActionAudit(
          draft.driverActionAudits,
          {
            auditId,
            requestId: effectiveRequestId,
            actionName: "reject_forwarded_order",
            driverId,
            offerEpoch: effectiveOfferEpoch,
            action: "reject",
            actorType: "ops_user",
            tenantId: null,
            createdAt: draft.updatedAt,
          },
        );
        return {
          draft,
          effectiveOfferEpoch,
          effectiveRequestId,
          auditId,
        };
      };

      const finalizeCommittedReject = (
        committed: ForwardedOrderRecord,
        effectiveOfferEpoch: number,
        effectiveRequestId: string,
        auditId: string,
      ) => {
        const auditLog = this.recordAudit(
          {
            actorId: driverId,
            actorType: "ops_user",
            tenantId: null,
            moduleName: "forwarder",
            actionName: "reject_forwarded_order",
            resourceType: "forwarded_order",
            resourceId: committed.mirrorOrderId,
            auditId,
            ...(reason?.trim()
              ? { oldValuesSummary: { reason: reason.trim() } }
              : {}),
            newValuesSummary: {
              status: committed.status,
              candidateDriverIds: committed.candidateDriverIds,
            },
          },
          effectiveRequestId,
        );
        this.recordDriverActionAudit(
          committed.mirrorOrderId,
          effectiveOfferEpoch,
          driverId,
          "reject",
          auditLog ?? {
            auditId,
            requestId: effectiveRequestId,
            actionName: "reject_forwarded_order",
            actorType: "ops_user",
            tenantId: null,
            createdAt: committed.updatedAt,
          },
        );

        return this.buildForwardedDriverActionResponse(
          "reject",
          "rejected",
          committed,
        );
      };

      const resolveProgressedRejectOrder = (
        adopted: ForwardedOrderRecord,
      ): ForwardedDriverActionResponse | null => {
        if (expectedOfferEpoch !== undefined) {
          this.assertOfferEpochMatchesOrThrow(
            adopted,
            driverId,
            expectedOfferEpoch,
          );
        }
        if (this.hasDispatchedAcceptRelayClaim(adopted, driverId)) {
          throw new ApiRequestError(
            HttpStatus.FORBIDDEN,
            "ACTION_NOT_AUTHORIZED",
            "Reject action is currently disabled for this order.",
            {
              driverId,
              taskId,
              action: "reject",
              disabledReasonCode: "FORWARDED_ACCEPT_ALREADY_DISPATCHED",
            },
          );
        }
        if (adopted.status !== "broadcasted") {
          return this.resolveNonBroadcastedRejectResponse(
            adopted,
            taskId,
            driverId,
          );
        }
        if (!adopted.candidateDriverIds.includes(driverId)) {
          throw this.driverTaskViewNotFound(taskId);
        }
        return null;
      };

      const handlePersistConflictOrFailure = async (
        draft: ForwardedOrderRecord,
        error: unknown,
        effectiveRequestId: string,
        baseline: ForwardedOrderRecord,
      ): Promise<ForwardedDriverActionResponse> => {
        const detail = error instanceof Error ? error.message : String(error);
        this.forwarderRepository?.reportPersistenceFailure(
          error,
          "reject_forwarded_order",
        );
        const {
          order: failedOrder,
          persisted,
          skipped,
        } = await this.markSyncFailed(
          draft,
          {
            errorCode: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
            errorMessage: `Durable persistence ACK was not received for reject_forwarded_order: ${detail}`,
            retryable: true,
            manualFallbackReason:
              "Local mirror write was not durably confirmed; verify canonical state via readback/reconciliation before retrying.",
          },
          effectiveRequestId,
          undefined,
          undefined,
          false,
          undefined,
          baseline,
          undefined,
          undefined,
          undefined,
          (locked) => this.hasDispatchedAcceptRelayClaim(locked, driverId),
        );
        if (skipped) {
          const progressed = resolveProgressedRejectOrder(failedOrder);
          if (progressed) {
            return progressed;
          }
        }
        throw new ApiRequestError(
          HttpStatus.BAD_GATEWAY,
          "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          "Forwarded order mirror write was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
          {
            orderId: draft.mirrorOrderId,
            context: "reject_forwarded_order",
            persisted,
          },
          true,
        );
      };

      if (typeof this.forwarderRepository?.withTransaction === "function") {
        let txDraft: ForwardedOrderRecord | null = null;
        let txBaseline: ForwardedOrderRecord = canonical;
        let txPersistAttempted = false;
        let txRequestId = requestId?.trim() || randomUUID();
        let txOutcome:
          | {
              executed: true;
              value:
                | { kind: "earlyReturn"; order: ForwardedOrderRecord }
                | { kind: "notFound" }
                | {
                    kind: "committed";
                    draft: ForwardedOrderRecord;
                    effectiveOfferEpoch: number;
                    effectiveRequestId: string;
                    auditId: string;
                  };
            }
          | { executed: false } = { executed: false };
        try {
          txOutcome = await this.forwarderRepository.withTransaction<
            | { kind: "earlyReturn"; order: ForwardedOrderRecord }
            | { kind: "notFound" }
            | {
                kind: "committed";
                draft: ForwardedOrderRecord;
                effectiveOfferEpoch: number;
                effectiveRequestId: string;
                auditId: string;
              }
          >(async (executor) => {
            await executor.query(
              "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
              [driverId],
            );
            await this.getDriverPlatformPresence(
              driverId,
              canonical.platformCode,
              { executor, lock: true },
            );
            const txOrder =
              (await this.forwarderRepository!.findOrderByMirrorId(
                taskId,
                executor,
                true,
              )) ?? canonical;
            txBaseline = this.cloneOrder(txOrder);
            if (expectedOfferEpoch !== undefined) {
              this.assertOfferEpochMatchesOrThrow(
                txOrder,
                driverId,
                expectedOfferEpoch,
              );
            }
            if (txOrder.status !== "broadcasted") {
              return { kind: "earlyReturn", order: txOrder };
            }
            if (!txOrder.candidateDriverIds.includes(driverId)) {
              return { kind: "notFound" };
            }
            const postLockPresence = await this.getDriverPlatformPresence(
              driverId,
              txOrder.platformCode,
              { executor, lock: false },
            );
            this.assertRejectDescriptorEnabledOrThrow(
              txOrder,
              postLockPresence,
              driverId,
            );
            const built = buildRejectDraft(txOrder);
            this.clearStaleMirrorWriteAckUncertainty(built.draft);
            txDraft = built.draft;
            txRequestId = built.effectiveRequestId;
            txPersistAttempted = true;
            await this.forwarderRepository!.persistChanges(
              { forwardedOrders: [this.cloneOrder(built.draft)] },
              executor,
            );
            return {
              kind: "committed",
              ...built,
            };
          });
        } catch (error) {
          if (txPersistAttempted && txDraft) {
            return handlePersistConflictOrFailure(
              txDraft,
              error,
              txRequestId,
              txBaseline,
            );
          }
          throw error;
        }

        if (txOutcome.executed) {
          if (txOutcome.value.kind === "notFound") {
            throw this.driverTaskViewNotFound(taskId);
          }
          if (txOutcome.value.kind === "earlyReturn") {
            const adopted = this.mergePersistedOrderState(
              this.requireOrder(taskId),
              txOutcome.value.order,
            );
            return this.resolveNonBroadcastedRejectResponse(
              adopted,
              taskId,
              driverId,
            );
          }
          this.commitOrder(txOutcome.value.draft);
          return finalizeCommittedReject(
            txOutcome.value.draft,
            txOutcome.value.effectiveOfferEpoch,
            txOutcome.value.effectiveRequestId,
            txOutcome.value.auditId,
          );
        }
      }

      // Non-transactional path: ensure presence is never older than the final
      // canonical order readback before evaluating descriptor and committing.
      for (let writeAttempt = 0; writeAttempt < 4; writeAttempt += 1) {
        if (writeAttempt > 0 && this.isRepositoryReadbackEnabled()) {
          canonical = await this.refreshOrderFromRepository(taskId);
          if (expectedOfferEpoch !== undefined) {
            this.assertOfferEpochMatchesOrThrow(
              canonical,
              driverId,
              expectedOfferEpoch,
            );
          }
          if (canonical.status !== "broadcasted") {
            return this.resolveNonBroadcastedRejectResponse(
              canonical,
              taskId,
              driverId,
            );
          }
          if (!canonical.candidateDriverIds.includes(driverId)) {
            throw this.driverTaskViewNotFound(taskId);
          }
        }
        let presence: PlatformPresenceRecord | null = null;
        let previousFingerprint: string | null = null;
        for (let pass = 0; pass < 4; pass += 1) {
          if (pass > 0 && this.isRepositoryReadbackEnabled()) {
            canonical = await this.refreshOrderFromRepository(taskId);
            if (expectedOfferEpoch !== undefined) {
              this.assertOfferEpochMatchesOrThrow(
                canonical,
                driverId,
                expectedOfferEpoch,
              );
            }
            if (canonical.status !== "broadcasted") {
              return this.resolveNonBroadcastedRejectResponse(
                canonical,
                taskId,
                driverId,
              );
            }
            if (!canonical.candidateDriverIds.includes(driverId)) {
              throw this.driverTaskViewNotFound(taskId);
            }
          }

          const presenceOrPromise = this.getDriverPlatformPresence(
            driverId,
            canonical.platformCode,
          );
          if (
            presenceOrPromise &&
            typeof (
              presenceOrPromise as PromiseLike<PlatformPresenceRecord | null>
            ).then === "function"
          ) {
            presence = await presenceOrPromise;
            if (this.isRepositoryReadbackEnabled()) {
              canonical = await this.refreshOrderFromRepository(taskId);
              if (expectedOfferEpoch !== undefined) {
                this.assertOfferEpochMatchesOrThrow(
                  canonical,
                  driverId,
                  expectedOfferEpoch,
                );
              }
              if (canonical.status !== "broadcasted") {
                return this.resolveNonBroadcastedRejectResponse(
                  canonical,
                  taskId,
                  driverId,
                );
              }
              if (!canonical.candidateDriverIds.includes(driverId)) {
                throw this.driverTaskViewNotFound(taskId);
              }
            }
            const syncPresence = this.getDriverPlatformPresenceSnapshotSync(
              driverId,
              canonical.platformCode,
            );
            if (syncPresence !== undefined) {
              presence =
                presence &&
                !this.resolvePresenceBlockMeta(
                  presence,
                  canonical.platformCode,
                  this.hasPlatformPresenceAuthority(),
                ).cannotReceiveOrders
                  ? syncPresence
                  : syncPresence &&
                      this.resolvePresenceBlockMeta(
                        syncPresence,
                        canonical.platformCode,
                        this.hasPlatformPresenceAuthority(),
                      ).cannotReceiveOrders
                    ? syncPresence
                    : presence;
              break;
            }
            const nextFingerprint = `${canonical.updatedAt}|${this.resolveRestoredOfferEpoch(canonical)}|${presence?.status ?? ""}|${presence?.bindingState ?? ""}|${presence?.bindingEpoch ?? ""}|${String(presence?.canReceiveOrders ?? "")}|${String(this.hasDispatchedAcceptRelayClaim(canonical, driverId))}`;
            if (previousFingerprint === nextFingerprint) {
              break;
            }
            previousFingerprint = nextFingerprint;
          } else {
            presence = presenceOrPromise as PlatformPresenceRecord | null;
            break;
          }
        }

        this.assertRejectDescriptorEnabledOrThrow(
          canonical,
          presence,
          driverId,
        );
        const finalSyncPresence = this.getDriverPlatformPresenceSnapshotSync(
          driverId,
          canonical.platformCode,
        );
        if (finalSyncPresence !== undefined) {
          this.assertRejectDescriptorEnabledOrThrow(
            canonical,
            finalSyncPresence,
            driverId,
          );
        }

        const { draft, effectiveOfferEpoch, effectiveRequestId, auditId } =
          buildRejectDraft(canonical);
        this.clearStaleMirrorWriteAckUncertainty(draft);
        if (!this.isRepositoryPersistenceEnabled()) {
          this.commitOrder(draft);
          return finalizeCommittedReject(
            draft,
            effectiveOfferEpoch,
            effectiveRequestId,
            auditId,
          );
        }
        try {
          await this.persistChanges(
            { forwardedOrders: [this.cloneOrder(draft)] },
            "reject_forwarded_order",
          );
        } catch (error) {
          if (
            writeAttempt < 3 &&
            error instanceof ForwardedOrderWriteConflictError
          ) {
            const progressed = await this.readLatestConflictingOrder(
              taskId,
              canonical,
            );
            if (progressed) {
              continue;
            }
          }
          return handlePersistConflictOrFailure(
            draft,
            error,
            effectiveRequestId,
            canonical,
          );
        }
        this.commitOrder(draft);
        return finalizeCommittedReject(
          draft,
          effectiveOfferEpoch,
          effectiveRequestId,
          auditId,
        );
      }
      throw new ApiRequestError(
        HttpStatus.BAD_GATEWAY,
        "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        "Forwarded order mirror write was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
        {
          orderId: taskId,
          context: "reject_forwarded_order",
          persisted: false,
        },
        true,
      );
    });
  }

  async broadcastOrder(
    orderId: string,
    command: BroadcastForwardedOrderCommand,
    requestId?: string,
  ) {
    return this.withLock(orderId, async () => {
      let canonical = this.isRepositoryReadbackEnabled()
        ? await this.refreshOrderFromRepository(orderId)
        : this.requireOrder(orderId);
      const serviceBucket = this.resolveServiceBucket(
        canonical.payload,
        canonical.authoritativeSnapshot,
      );
      const operatorContext = this.extractForwardedOperatorContext(canonical);
      if (operatorContext.operatingAuthorizationId) {
        await this.regulatoryRegistryService.prepareOperatingAuthorizationOperator?.(
          operatorContext.operatingAuthorizationId,
        );
      }
      const prepareSuppressions =
        this.regulatoryRegistryService.prepareMatchingSuppressions?.();
      if (
        prepareSuppressions &&
        typeof (prepareSuppressions as PromiseLike<unknown>).then === "function"
      ) {
        await prepareSuppressions;
      }
      const nowMs = Date.now();
      const suppressionTarget = {
        platformCode: canonical.platformCode,
        serviceBucket,
        failClosedOnUnknownScope: true,
      };
      const eligibleDrivers = new Set(
        (this.vehicleEligibilityService
          ? this.vehicleEligibilityService.listEligibleSupply(
              "third_party_forwarded_order",
              {
                serviceBucketOverride: serviceBucket,
                platformCode: canonical.platformCode,
                failClosedOnUnknownScope: true,
                ...(operatorContext.hasOperatorContext
                  ? {
                      requestingOperatorId:
                        operatorContext.requestingOperatorId,
                      operatingAuthorizationId:
                        operatorContext.operatingAuthorizationId,
                      auditRefusal: true,
                      ...(requestId ? { requestId } : {}),
                    }
                  : {}),
              },
            )
          : operatorContext.hasOperatorContext
            ? this.regulatoryRegistryService.getEligibleCandidates(
                serviceBucket,
                null,
                {
                  platformCode: canonical.platformCode,
                  failClosedOnUnknownScope: true,
                  requestingOperatorId: operatorContext.requestingOperatorId,
                  operatingAuthorizationId:
                    operatorContext.operatingAuthorizationId,
                  auditRefusal: true,
                  ...(requestId ? { requestId } : {}),
                },
              )
            : this.regulatoryRegistryService.getEligibleCandidates(
                serviceBucket,
                null,
                {
                  platformCode: canonical.platformCode,
                  failClosedOnUnknownScope: true,
                },
              )
        )
          .map((candidate) => candidate.driverId)
          .filter(
            (driverId) =>
              !(
                this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
                  driverId,
                  nowMs,
                  suppressionTarget,
                ) ?? false
              ),
          ),
      );
      const requestedDrivers =
        command.candidateDriverIds.length > 0
          ? command.candidateDriverIds
          : [...eligibleDrivers];
      const candidateDriverIdsAfterSuppression = requestedDrivers.filter(
        (driverId) =>
          eligibleDrivers.has(driverId) &&
          !(
            this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
              driverId,
              nowMs,
              suppressionTarget,
            ) ?? false
          ),
      );
      const hasPresenceAuthority = this.hasPlatformPresenceAuthority();
      const presenceEligibleDrivers: string[] = [];
      let awaitedPresence = false;
      for (const driverId of candidateDriverIdsAfterSuppression) {
        const presenceOrPromise = this.getDriverPlatformPresence(
          driverId,
          canonical.platformCode,
        );
        let presence: PlatformPresenceRecord | null;
        if (
          presenceOrPromise &&
          typeof (
            presenceOrPromise as PromiseLike<PlatformPresenceRecord | null>
          ).then === "function"
        ) {
          awaitedPresence = true;
          presence = await presenceOrPromise;
        } else {
          presence = presenceOrPromise as PlatformPresenceRecord | null;
        }
        const presenceMeta = this.resolvePresenceBlockMeta(
          presence,
          canonical.platformCode,
          hasPresenceAuthority,
        );
        if (presenceMeta.cannotReceiveOrders) {
          continue;
        }
        presenceEligibleDrivers.push(driverId);
      }
      let candidateDriverIds = presenceEligibleDrivers;
      if (presenceEligibleDrivers.length > 0 && awaitedPresence) {
        const refreshedSuppressions =
          this.regulatoryRegistryService.prepareMatchingSuppressions?.();
        if (
          refreshedSuppressions &&
          typeof (refreshedSuppressions as PromiseLike<unknown>).then ===
            "function"
        ) {
          await refreshedSuppressions;
        }
        const postPresenceNowMs = Date.now();
        candidateDriverIds = presenceEligibleDrivers.filter(
          (driverId) =>
            !(
              this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
                driverId,
                postPresenceNowMs,
                suppressionTarget,
              ) ?? false
            ),
        );
      }
      if (candidateDriverIds.length === 0) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "NO_ELIGIBLE_FORWARDER_CANDIDATES",
          "Forwarded order broadcast requires at least one locally eligible driver.",
          {
            orderId,
          },
        );
      }

      const throwNoEligibleCandidates = (): never => {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "NO_ELIGIBLE_FORWARDER_CANDIDATES",
          "Forwarded order broadcast requires at least one locally eligible driver.",
          {
            orderId,
          },
        );
      };

      const filterEligibleViaSyncSnapshots = (
        drivers: readonly string[],
        platformCode: PlatformCode,
      ): string[] => {
        const nowMs = Date.now();
        return drivers.filter((driverId) => {
          if (
            this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
              driverId,
              nowMs,
              suppressionTarget,
            ) ??
            false
          ) {
            return false;
          }
          const syncPresence = this.getDriverPlatformPresenceSnapshotSync(
            driverId,
            platformCode,
          );
          if (syncPresence !== undefined) {
            const syncMeta = this.resolvePresenceBlockMeta(
              syncPresence,
              platformCode,
              hasPresenceAuthority,
            );
            if (syncMeta.cannotReceiveOrders) {
              return false;
            }
          }
          return true;
        });
      };

      const buildDraftForBroadcast = (
        baseOrder: ForwardedOrderRecord,
        drivers: readonly string[],
      ) => {
        const draft = this.cloneOrder(baseOrder);
        const nextOfferEpoch =
          Math.max(
            this.orderOfferEpochs.get(baseOrder.mirrorOrderId) ?? 0,
            this.resolveRestoredOfferEpoch(baseOrder),
          ) + 1;
        draft.offerEpoch = nextOfferEpoch;
        draft.status = "broadcasted";
        draft.acceptedDriverId = null;
        draft.acceptRelayClaim = null;
        draft.acceptRelayClaims = null;
        draft.lastNativeStatus = null;
        (draft as ForwardedOrderRecordWithNativeOrder).nativeEventOrderState =
          null;
        draft.authoritativeSnapshot = this.nativeSnapshot(draft);
        draft.candidateDriverIds = [...drivers];
        if (draft.reconciliationJob) {
          (
            draft as ForwardedOrderRecordWithNativeOrder
          ).reconciliationJobHistory = this.archiveReconciliationJob(
            (draft as ForwardedOrderRecordWithNativeOrder)
              .reconciliationJobHistory,
            draft.reconciliationJob,
          );
          draft.reconciliationJob = null;
        }
        draft.lastSyncError = null;
        draft.manualFallback = {
          required: false,
          reason: null,
          requestedAt: null,
          requestedBy: null,
          notes: null,
        };
        draft.updatedAt = this.nextMonotonicUpdatedAt(baseOrder);
        const adapterHealth = this.updateAdapterHealth(
          draft.platformCode,
          this.buildHealthyAdapterHealthPatch(draft.platformCode),
        );
        return { draft, nextOfferEpoch, adapterHealth };
      };

      let txOutcome:
        | {
            executed: true;
            value:
              | { kind: "no_candidates" }
              | {
                  kind: "committed";
                  draft: ForwardedOrderRecord;
                  nextOfferEpoch: number;
                };
          }
        | { executed: false } = { executed: false };

      if (typeof this.forwarderRepository?.withTransaction === "function") {
        let txDraft: ForwardedOrderRecord | null = null;
        let txBaseline: ForwardedOrderRecord = canonical;
        let txPersistAttempted = false;
        try {
          txOutcome = await this.forwarderRepository.withTransaction<
            | { kind: "no_candidates" }
            | {
                kind: "committed";
                draft: ForwardedOrderRecord;
                nextOfferEpoch: number;
              }
          >(async (executor) => {
            const lockOrderDrivers = [...new Set(candidateDriverIds)].sort();
            const txEligibleSet = new Set<string>();
            for (const driverId of lockOrderDrivers) {
              let driverSuppressed = false;
              if (
                typeof this.regulatoryRegistryService
                  .assertCurrentMatchingSuppressionClear === "function"
              ) {
                try {
                  const res =
                    this.regulatoryRegistryService.assertCurrentMatchingSuppressionClear(
                      driverId,
                      executor,
                      suppressionTarget,
                    );
                  if (
                    res &&
                    typeof (res as PromiseLike<unknown>).then === "function"
                  ) {
                    await res;
                  }
                } catch (error) {
                  if (
                    error instanceof ApiRequestError &&
                    error.code === "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT"
                  ) {
                    driverSuppressed = true;
                  } else {
                    throw error;
                  }
                }
              } else {
                await executor.query(
                  "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
                  [driverId],
                );
                driverSuppressed =
                  this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
                    driverId,
                    Date.now(),
                    suppressionTarget,
                  ) ?? false;
              }
              if (driverSuppressed) {
                continue;
              }
              const presenceOrPromise = this.getDriverPlatformPresence(
                driverId,
                canonical.platformCode,
                { executor, lock: true },
              );
              const presence =
                presenceOrPromise &&
                typeof (
                  presenceOrPromise as PromiseLike<PlatformPresenceRecord | null>
                ).then === "function"
                  ? await presenceOrPromise
                  : (presenceOrPromise as PlatformPresenceRecord | null);
              const presenceMeta = this.resolvePresenceBlockMeta(
                presence,
                canonical.platformCode,
                hasPresenceAuthority,
              );
              if (!presenceMeta.cannotReceiveOrders) {
                txEligibleSet.add(driverId);
              }
            }
            const txOrder =
              (await this.forwarderRepository!.findOrderByMirrorId(
                orderId,
                executor,
                true,
              )) ?? canonical;
            txBaseline = this.cloneOrder(txOrder);
            const postLockEligibleDrivers: string[] = [];
            for (const driverId of candidateDriverIds) {
              if (!txEligibleSet.has(driverId)) {
                continue;
              }
              let stillSuppressed = false;
              if (
                typeof this.regulatoryRegistryService
                  .assertCurrentMatchingSuppressionClear === "function"
              ) {
                try {
                  const res =
                    this.regulatoryRegistryService.assertCurrentMatchingSuppressionClear(
                      driverId,
                      executor,
                      suppressionTarget,
                    );
                  if (
                    res &&
                    typeof (res as PromiseLike<unknown>).then === "function"
                  ) {
                    await res;
                  }
                } catch (error) {
                  if (
                    error instanceof ApiRequestError &&
                    error.code === "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT"
                  ) {
                    stillSuppressed = true;
                  } else {
                    throw error;
                  }
                }
              } else {
                stillSuppressed =
                  this.regulatoryRegistryService.hasActiveMatchingSuppression?.(
                    driverId,
                    Date.now(),
                    suppressionTarget,
                  ) ?? false;
              }
              if (stillSuppressed) {
                continue;
              }
              const postLockPresenceOrPromise = this.getDriverPlatformPresence(
                driverId,
                txOrder.platformCode,
                { executor, lock: false },
              );
              const postLockPresence =
                postLockPresenceOrPromise &&
                typeof (
                  postLockPresenceOrPromise as PromiseLike<PlatformPresenceRecord | null>
                ).then === "function"
                  ? await postLockPresenceOrPromise
                  : (postLockPresenceOrPromise as PlatformPresenceRecord | null);
              const postLockMeta = this.resolvePresenceBlockMeta(
                postLockPresence,
                txOrder.platformCode,
                hasPresenceAuthority,
              );
              if (!postLockMeta.cannotReceiveOrders) {
                postLockEligibleDrivers.push(driverId);
              }
            }
            const finalDrivers = postLockEligibleDrivers;
            if (finalDrivers.length === 0) {
              return { kind: "no_candidates" };
            }
            const { draft, nextOfferEpoch, adapterHealth } =
              buildDraftForBroadcast(txOrder, finalDrivers);
            this.clearStaleMirrorWriteAckUncertainty(draft);
            txDraft = draft;
            txPersistAttempted = true;
            await this.forwarderRepository!.persistChanges(
              {
                forwardedOrders: [this.cloneOrder(draft)],
                adapterHealth: [{ ...adapterHealth }],
              },
              executor,
            );
            return { kind: "committed", draft, nextOfferEpoch };
          });
        } catch (error) {
          if (txPersistAttempted && txDraft) {
            const detail =
              error instanceof Error ? error.message : String(error);
            this.forwarderRepository.reportPersistenceFailure(
              error,
              "broadcast_forwarded_order",
            );
            const { persisted } = await this.markSyncFailed(
              txDraft,
              {
                errorCode: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
                errorMessage: `Durable persistence ACK was not received for broadcast_forwarded_order: ${detail}`,
                retryable: true,
                manualFallbackReason:
                  "Local mirror write was not durably confirmed; verify canonical state via readback/reconciliation before retrying.",
              },
              requestId,
              undefined,
              undefined,
              false,
              undefined,
              txBaseline,
            );
            throw new ApiRequestError(
              HttpStatus.BAD_GATEWAY,
              "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
              "Forwarded order mirror write was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
              {
                orderId: (txDraft as ForwardedOrderRecord).mirrorOrderId,
                context: "broadcast_forwarded_order",
                persisted,
              },
              true,
            );
          }
          throw error;
        }
      }

      if (txOutcome.executed) {
        if (txOutcome.value.kind !== "committed") {
          return throwNoEligibleCandidates();
        }
        const committedTx = txOutcome.value.draft;
        this.commitOrder(committedTx);
        this.orderOfferEpochs.set(
          committedTx.mirrorOrderId,
          txOutcome.value.nextOfferEpoch,
        );
        this.orderAcceptRequestIds.delete(committedTx.mirrorOrderId);
        this.urgentPushDispatcher?.dispatchTaskOffered(
          this.buildOrderPush(
            committedTx,
            committedTx.candidateDriverIds,
            requestId,
          ),
        );
        this.recordAudit(
          {
            actorId: null,
            actorType: "system",
            tenantId: null,
            moduleName: "forwarder",
            actionName: "broadcast_forwarded_order",
            resourceType: "forwarded_order",
            resourceId: committedTx.mirrorOrderId,
            newValuesSummary: {
              status: committedTx.status,
              candidateDriverIds: committedTx.candidateDriverIds,
            },
          },
          requestId,
        );

        return {
          mirrorOrderId: committedTx.mirrorOrderId,
          status: committedTx.status,
          candidateDriverIds: [...committedTx.candidateDriverIds],
        };
      }

      if (this.isRepositoryReadbackEnabled()) {
        let previousFingerprint: string | null = null;
        for (let pass = 0; pass < 4; pass += 1) {
          canonical = await this.refreshOrderFromRepository(orderId);
          const postReadbackPresenceEligible: string[] = [];
          const presenceFingerprints: string[] = [];
          let passAwaitedPresence = false;
          for (const driverId of candidateDriverIds) {
            const presenceOrPromise = this.getDriverPlatformPresence(
              driverId,
              canonical.platformCode,
            );
            let presence: PlatformPresenceRecord | null;
            if (
              presenceOrPromise &&
              typeof (
                presenceOrPromise as PromiseLike<PlatformPresenceRecord | null>
              ).then === "function"
            ) {
              passAwaitedPresence = true;
              presence = await presenceOrPromise;
            } else {
              presence = presenceOrPromise as PlatformPresenceRecord | null;
            }
            const presenceMeta = this.resolvePresenceBlockMeta(
              presence,
              canonical.platformCode,
              hasPresenceAuthority,
            );
            if (presenceMeta.cannotReceiveOrders) {
              continue;
            }
            postReadbackPresenceEligible.push(driverId);
            presenceFingerprints.push(
              `${driverId}:${presence?.status ?? ""}:${presence?.bindingState ?? ""}:${presence?.bindingEpoch ?? ""}:${String(presence?.canReceiveOrders ?? "")}`,
            );
          }
          candidateDriverIds = postReadbackPresenceEligible;
          if (candidateDriverIds.length === 0) {
            throwNoEligibleCandidates();
          }
          let awaitedFinalSuppressions = false;
          const finalSuppressions =
            this.regulatoryRegistryService.prepareMatchingSuppressions?.();
          if (
            finalSuppressions &&
            typeof (finalSuppressions as PromiseLike<unknown>).then ===
              "function"
          ) {
            awaitedFinalSuppressions = true;
            await finalSuppressions;
          }
          candidateDriverIds = filterEligibleViaSyncSnapshots(
            candidateDriverIds,
            canonical.platformCode,
          );
          if (candidateDriverIds.length === 0) {
            throwNoEligibleCandidates();
          }
          const hasSyncSnapshotAuthority = candidateDriverIds.every(
            (driverId) =>
              this.getDriverPlatformPresenceSnapshotSync(
                driverId,
                canonical.platformCode,
              ) !== undefined,
          );
          if (hasSyncSnapshotAuthority || !awaitedFinalSuppressions) {
            if (!passAwaitedPresence || hasSyncSnapshotAuthority) {
              break;
            }
          }
          const nextFingerprint = `${canonical.updatedAt}|${this.resolveRestoredOfferEpoch(canonical)}|${presenceFingerprints.join(",")}|${candidateDriverIds.join(",")}`;
          if (previousFingerprint === nextFingerprint) {
            break;
          }
          previousFingerprint = nextFingerprint;
        }
      } else {
        candidateDriverIds = filterEligibleViaSyncSnapshots(
          candidateDriverIds,
          canonical.platformCode,
        );
        if (candidateDriverIds.length === 0) {
          throwNoEligibleCandidates();
        }
      }

      candidateDriverIds = filterEligibleViaSyncSnapshots(
        candidateDriverIds,
        canonical.platformCode,
      );
      if (candidateDriverIds.length === 0) {
        throwNoEligibleCandidates();
      }
      const { draft, nextOfferEpoch, adapterHealth } = buildDraftForBroadcast(
        canonical,
        candidateDriverIds,
      );
      let committed: ForwardedOrderRecord;
      if (!this.isRepositoryPersistenceEnabled()) {
        this.clearStaleMirrorWriteAckUncertainty(draft);
        this.commitOrder(draft);
        committed = draft;
      } else {
        committed = await this.persistOrFail(
          draft,
          {
            adapterHealth: [{ ...adapterHealth }],
          },
          "broadcast_forwarded_order",
          requestId,
          undefined,
          undefined,
          undefined,
          canonical,
        );
      }
      this.orderOfferEpochs.set(committed.mirrorOrderId, nextOfferEpoch);
      this.orderAcceptRequestIds.delete(committed.mirrorOrderId);
      this.recordAudit(
        {
          actorId: null,
          actorType: "system",
          tenantId: null,
          moduleName: "forwarder",
          actionName: "broadcast_forwarded_order",
          resourceType: "forwarded_order",
          resourceId: committed.mirrorOrderId,
          newValuesSummary: {
            status: committed.status,
            candidateDriverIds: committed.candidateDriverIds,
          },
        },
        requestId,
      );

      return {
        mirrorOrderId: committed.mirrorOrderId,
        status: committed.status,
        candidateDriverIds: [...committed.candidateDriverIds],
      };
    });
  }

  private assertDriverAcceptMatchingSuppressionClear(
    order: ForwardedOrderRecord,
    driverId: string,
    executor?: Pick<DatabaseService, "query">,
  ): void | Promise<void> {
    const registry = this.regulatoryRegistryService as
      | Partial<RegulatoryRegistryService>
      | undefined;
    if (!registry) {
      return;
    }
    const serviceBucket = this.resolveServiceBucket(
      order.payload,
      order.authoritativeSnapshot,
    );
    const target = {
      platformCode: order.platformCode?.trim() || null,
      serviceBucket,
      failClosedOnUnknownScope: true,
    };
    const mapSuppressionError = (error: unknown): never => {
      if (
        error instanceof ApiRequestError &&
        error.code === "ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT"
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "MATCHING_SUPPRESSED",
          "Driver has an active matching suppression and cannot accept this order.",
          {
            driverId,
            taskId: order.mirrorOrderId,
            orderId: order.mirrorOrderId,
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
          "Driver has an active matching suppression and cannot accept this order.",
          {
            driverId,
            taskId: order.mirrorOrderId,
            orderId: order.mirrorOrderId,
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

  private assertOfferEpochMatchesOrThrow(
    order: ForwardedOrderRecord,
    driverId: string,
    expectedOfferEpoch: number,
  ): void {
    const latestOfferEpoch = Math.max(
      this.orderOfferEpochs.get(order.mirrorOrderId) ?? 0,
      this.resolveRestoredOfferEpoch(order),
    );
    if (latestOfferEpoch === expectedOfferEpoch) {
      return;
    }
    if (
      !order.candidateDriverIds.includes(driverId) &&
      order.acceptedDriverId !== driverId
    ) {
      throw this.driverTaskViewNotFound(order.mirrorOrderId);
    }
    throw new ApiRequestError(
      HttpStatus.CONFLICT,
      "FORWARDED_OFFER_SUPERSEDED",
      "Forwarded offer was re-dispatched while local action was in flight.",
      {
        orderId: order.mirrorOrderId,
        driverId,
        offerEpoch: expectedOfferEpoch,
        currentOfferEpoch: latestOfferEpoch,
      },
    );
  }

  private assertAcceptDescriptorEnabledOrThrow(
    order: ForwardedOrderRecord,
    driverId: string,
    presence: PlatformPresenceRecord | null,
  ): void {
    const isSuppressed = this.isDriverAcceptMatchingSuppressedNow(
      order,
      driverId,
    );
    const latestView = this.mapForwardedOrderToView(order, presence, driverId);
    const presenceMeta = this.resolvePresenceBlockMeta(
      presence,
      order.platformCode,
      this.hasPlatformPresenceAuthority(),
    );
    const acceptDescriptor = buildTaskAvailableActions(latestView, {
      isSuppressed,
      isDriverWriter: true,
      platformCannotReceiveOrders: presenceMeta.cannotReceiveOrders,
      ...(presenceMeta.disabledReasonCode
        ? { platformBlockedReasonCode: presenceMeta.disabledReasonCode }
        : {}),
    }).find((item) => item.action === "accept");
    if (!acceptDescriptor || !acceptDescriptor.enabled) {
      if (
        isSuppressed ||
        acceptDescriptor?.disabledReasonCode === "MATCHING_SUPPRESSED"
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "MATCHING_SUPPRESSED",
          "Driver has an active matching suppression and cannot accept this order.",
          {
            driverId,
            taskId: order.mirrorOrderId,
            orderId: order.mirrorOrderId,
            disabledReasonCode: "MATCHING_SUPPRESSED",
          },
        );
      }
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "ACTION_NOT_AUTHORIZED",
        "Accept action is currently disabled for this order.",
        {
          driverId,
          taskId: order.mirrorOrderId,
          action: "accept",
          disabledReasonCode:
            acceptDescriptor?.disabledReasonCode ?? "ACTION_DISABLED",
        },
      );
    }
  }

  private resolveStaleRelayState(
    orderId: string,
    driverId: string,
    expectedOfferEpoch: number,
  ): {
    fresh: ForwardedOrderRecord;
    earlyReturn?: {
      status: ForwardedOrderStatus;
      acceptedDriverId: string | null;
    };
  } {
    const fresh = this.requireOrder(orderId);
    this.assertOfferEpochMatchesOrThrow(fresh, driverId, expectedOfferEpoch);
    if (!fresh.candidateDriverIds.includes(driverId)) {
      return {
        fresh,
        earlyReturn: {
          status: fresh.status,
          acceptedDriverId: fresh.acceptedDriverId,
        },
      };
    }
    if (fresh.status !== "broadcasted") {
      return {
        fresh,
        earlyReturn: {
          status: fresh.status,
          acceptedDriverId: fresh.acceptedDriverId,
        },
      };
    }
    return { fresh };
  }

  private resolveRestoredOfferEpoch(order: ForwardedOrderRecord): number {
    return resolveEffectiveForwardedOfferEpoch(order);
  }

  private getAcceptRelayClaimForDriver(
    order: ForwardedOrderRecord,
    driverId: string,
  ): ForwardedOrderAcceptRelayClaim | null {
    return (
      order.acceptRelayClaims?.[driverId] ??
      (order.acceptRelayClaim?.driverId === driverId
        ? order.acceptRelayClaim
        : null)
    );
  }

  private upsertPersistedDriverActionAudit(
    existing: readonly ForwardedOrderDriverActionAuditBinding[] | undefined,
    next: ForwardedOrderDriverActionAuditBinding,
  ): ForwardedOrderDriverActionAuditBinding[] {
    const existingList = existing ?? [];
    const alreadyBound = existingList.find(
      (entry) =>
        entry.offerEpoch === next.offerEpoch &&
        entry.driverId === next.driverId &&
        entry.action === next.action,
    );
    if (alreadyBound) {
      return existingList.map((entry) => ({ ...entry }));
    }
    return [...existingList.map((entry) => ({ ...entry })), { ...next }];
  }

  private isDriverAcceptMatchingSuppressedNow(
    order: ForwardedOrderRecord,
    driverId: string,
  ): boolean {
    const registry = this.regulatoryRegistryService as unknown as {
      hasActiveMatchingSuppression?: (
        targetDriverId: string,
        at?: number,
        target?: {
          platformCode?: string | null;
          serviceBucket?: string | null;
          failClosedOnUnknownScope?: boolean;
        },
      ) => boolean;
    };
    if (typeof registry.hasActiveMatchingSuppression !== "function") {
      return false;
    }
    const serviceBucket = this.resolveServiceBucket(
      order.payload,
      order.authoritativeSnapshot,
    );
    return Boolean(
      registry.hasActiveMatchingSuppression(driverId, Date.now(), {
        platformCode: order.platformCode,
        serviceBucket,
        failClosedOnUnknownScope: true,
      }),
    );
  }

  private nextMonotonicUpdatedAt(
    canonical?: ForwardedOrderRecord | null,
  ): string {
    const nowMs = Date.now();
    const prevMs = canonical?.updatedAt
      ? Date.parse(canonical.updatedAt)
      : Number.NaN;
    const nextMs = Number.isFinite(prevMs)
      ? Math.max(nowMs, prevMs + 1)
      : nowMs;
    return new Date(nextMs).toISOString();
  }

  private mergePersistedDriverActionAudits(
    localAudits: readonly ForwardedOrderDriverActionAuditBinding[] | undefined,
    persistedAudits:
      | readonly ForwardedOrderDriverActionAuditBinding[]
      | undefined,
  ): ForwardedOrderDriverActionAuditBinding[] | undefined {
    const merged = new Map<string, ForwardedOrderDriverActionAuditBinding>();
    for (const entry of localAudits ?? []) {
      merged.set(`${entry.offerEpoch}::${entry.driverId}::${entry.action}`, {
        ...entry,
      });
    }
    for (const entry of persistedAudits ?? []) {
      merged.set(`${entry.offerEpoch}::${entry.driverId}::${entry.action}`, {
        ...entry,
      });
    }
    if (merged.size === 0) {
      return undefined;
    }
    return [...merged.values()].sort(
      (left, right) => left.offerEpoch - right.offerEpoch,
    );
  }

  private getDispatchedAcceptRelayClaimsForEpoch(
    order: ForwardedOrderRecord,
    offerEpoch: number,
  ): ForwardedOrderAcceptRelayClaim[] {
    const byDriver = new Map<string, ForwardedOrderAcceptRelayClaim>();
    for (const [driverId, claim] of Object.entries(
      order.acceptRelayClaims ?? {},
    )) {
      if (
        claim &&
        claim.driverId === driverId &&
        claim.offerEpoch === offerEpoch &&
        claim.state === "dispatched" &&
        order.candidateDriverIds.includes(driverId)
      ) {
        byDriver.set(driverId, claim);
      }
    }
    if (
      order.acceptRelayClaim &&
      order.acceptRelayClaim.offerEpoch === offerEpoch &&
      order.acceptRelayClaim.state === "dispatched" &&
      order.candidateDriverIds.includes(order.acceptRelayClaim.driverId) &&
      !byDriver.has(order.acceptRelayClaim.driverId)
    ) {
      byDriver.set(order.acceptRelayClaim.driverId, order.acceptRelayClaim);
    }
    return [...byDriver.values()];
  }

  private hasDispatchedAcceptRelayClaimForEpoch(
    order: ForwardedOrderRecord,
    driverId: string,
    offerEpoch: number,
  ): boolean {
    if (!driverId || offerEpoch <= 0) {
      return false;
    }
    const claim = this.getAcceptRelayClaimForDriver(order, driverId);
    if (!claim) {
      return false;
    }
    return (
      claim.driverId === driverId &&
      claim.offerEpoch === offerEpoch &&
      claim.state === "dispatched"
    );
  }

  private retainDispatchedAcceptRelayClaimsForEpoch(
    order: ForwardedOrderRecord,
    offerEpoch: number,
  ): Record<string, ForwardedOrderAcceptRelayClaim> | null {
    const dispatched = this.getDispatchedAcceptRelayClaimsForEpoch(
      order,
      offerEpoch,
    );
    if (dispatched.length === 0) {
      return null;
    }
    const retained: Record<string, ForwardedOrderAcceptRelayClaim> = {};
    for (const claim of dispatched) {
      retained[claim.driverId] = { ...claim };
    }
    return retained;
  }

  private readPayloadDriverId(
    payload: Record<string, unknown> | undefined,
  ): string | null {
    if (!payload) {
      return null;
    }
    if (
      typeof payload.acceptedDriverId === "string" &&
      payload.acceptedDriverId.trim().length > 0
    ) {
      return payload.acceptedDriverId.trim();
    }
    if (
      typeof payload.driverId === "string" &&
      payload.driverId.trim().length > 0
    ) {
      return payload.driverId.trim();
    }
    return null;
  }

  private resolveRoundConfirmationState(
    canonical: ForwardedOrderRecord,
    offerEpoch: number,
  ): ForwardedRoundConfirmationState {
    return resolveForwardedRoundConfirmationState(canonical, offerEpoch);
  }

  private resolveConfirmationAttribution(
    canonical: ForwardedOrderRecord,
    offerEpoch: number,
    payload?: Record<string, unknown>,
  ): {
    acceptedDriverId: string | null;
    attributedClaim: ForwardedOrderAcceptRelayClaim | null;
  } {
    const dispatched = this.getDispatchedAcceptRelayClaimsForEpoch(
      canonical,
      offerEpoch,
    );
    const payloadDriverId = this.readPayloadDriverId(payload) ?? "";

    if (payloadDriverId) {
      const matched =
        dispatched.find((claim) => claim.driverId === payloadDriverId) ?? null;
      if (matched) {
        return {
          acceptedDriverId: matched.driverId,
          attributedClaim: matched,
        };
      }
      if (
        dispatched.length === 0 &&
        canonical.acceptedDriverId === payloadDriverId
      ) {
        return {
          acceptedDriverId: payloadDriverId,
          attributedClaim: null,
        };
      }
      return {
        acceptedDriverId: null,
        attributedClaim: null,
      };
    }

    const roundConfirmation = this.resolveRoundConfirmationState(
      canonical,
      offerEpoch,
    );
    if (roundConfirmation.state === "confirmed_local") {
      return {
        acceptedDriverId: roundConfirmation.driverId,
        attributedClaim: null,
      };
    }
    if (roundConfirmation.state === "confirmed_non_local") {
      return {
        acceptedDriverId: null,
        attributedClaim: null,
      };
    }
    if (dispatched.length === 1) {
      return {
        acceptedDriverId: dispatched[0]!.driverId,
        attributedClaim: dispatched[0]!,
      };
    }
    if (dispatched.length > 1) {
      return {
        acceptedDriverId: null,
        attributedClaim: null,
      };
    }
    return {
      acceptedDriverId: canonical.acceptedDriverId,
      attributedClaim: null,
    };
  }

  private async readLatestConflictingOrder(
    orderId: string,
    previous: ForwardedOrderRecord,
  ): Promise<ForwardedOrderRecord | null> {
    if (!this.isRepositoryReadbackEnabled() || !this.forwarderRepository) {
      return null;
    }
    const latest =
      (await this.forwarderRepository.findOrderByMirrorId?.(orderId)) ??
      (await this.forwarderRepository.findOrderByIdentity?.(
        previous.platformCode,
        previous.externalOrderId,
      ));
    if (!latest || latest.mirrorOrderId !== previous.mirrorOrderId) {
      return null;
    }
    const prevEpoch = this.resolveRestoredOfferEpoch(previous);
    const latestEpoch = this.resolveRestoredOfferEpoch(latest);
    const progressed =
      latestEpoch > prevEpoch ||
      latest.updatedAt > previous.updatedAt ||
      latest.status !== previous.status ||
      latest.acceptedDriverId !== previous.acceptedDriverId ||
      !this.areAcceptRelayClaimMapsEqual(
        latest.acceptRelayClaims,
        previous.acceptRelayClaims,
      ) ||
      (latest.driverActionAudits?.length ?? 0) !==
        (previous.driverActionAudits?.length ?? 0);
    if (!progressed) {
      return null;
    }
    const local = this.forwardedOrders.find(
      (order) => order.mirrorOrderId === orderId,
    );
    return local
      ? this.mergePersistedOrderState(local, latest)
      : this.cloneOrder(latest);
  }

  private isRepositoryPersistenceEnabled(): boolean {
    if (!this.forwarderRepository) {
      return false;
    }
    if (typeof this.forwarderRepository.isEnabled === "function") {
      return this.forwarderRepository.isEnabled();
    }
    return typeof this.forwarderRepository.persistChanges === "function";
  }

  private isRepositoryReadbackEnabled(): boolean {
    return Boolean(
      typeof this.forwarderRepository?.isEnabled === "function" &&
      this.forwarderRepository.isEnabled() &&
      (typeof this.forwarderRepository.findOrderByIdentity === "function" ||
        typeof this.forwarderRepository.findOrderByMirrorId === "function"),
    );
  }

  private async refreshOrderFromRepository(
    orderId: string,
  ): Promise<ForwardedOrderRecord> {
    const repository = this.forwarderRepository;
    if (!repository || !this.isRepositoryReadbackEnabled()) {
      return this.requireOrder(orderId);
    }
    const local = this.forwardedOrders.find(
      (order) => order.mirrorOrderId === orderId,
    );
    const persisted =
      local && typeof repository.findOrderByIdentity === "function"
        ? await repository.findOrderByIdentity(
            local.platformCode,
            local.externalOrderId,
          )
        : typeof repository.findOrderByMirrorId === "function"
          ? await repository.findOrderByMirrorId(orderId)
          : null;
    if (!persisted || persisted.mirrorOrderId !== orderId) {
      return this.requireOrder(orderId);
    }
    return this.applyOrderReadback(persisted);
  }

  private applyOrderReadback(
    persisted: ForwardedOrderRecord,
  ): ForwardedOrderRecord {
    // Even a cold lookup may return after another request populated the
    // cache and recorded an unacknowledged fallback. Merge at read completion.
    const current = this.forwardedOrders.find(
      (order) => order.mirrorOrderId === persisted.mirrorOrderId,
    );
    if (current) {
      return this.mergePersistedOrderState(current, persisted);
    }
    const discovered = this.cloneOrder(persisted);
    this.commitOrder(discovered);
    this.hydrateOrderAuditState(discovered);
    return discovered;
  }

  // Shared by `refreshOrderFromRepository` (one order, one query) and
  // `refreshForwardedOrdersForRead` (every known order, reconciled in-memory
  // against a SINGLE bulk `loadState()` already fetched for that call) so
  // list reads can pick up another instance's status/round changes without
  // issuing one extra query per locally-known order.
  private mergePersistedOrderState(
    local: ForwardedOrderRecord,
    persisted: ForwardedOrderRecord,
  ): ForwardedOrderRecord {
    const localEpoch = Math.max(
      this.orderOfferEpochs.get(local.mirrorOrderId) ?? 0,
      this.resolveRestoredOfferEpoch(local),
    );
    const persistedEpoch = this.resolveRestoredOfferEpoch(persisted);
    const mergedAudits = this.mergePersistedDriverActionAudits(
      local.driverActionAudits,
      persisted.driverActionAudits,
    );
    const localAuditKeys = new Set(
      (local.driverActionAudits ?? []).map(
        (entry) =>
          `${entry.offerEpoch}::${entry.driverId}::${entry.action}::${entry.auditId}::${entry.requestId}::${entry.actionName}`,
      ),
    );
    const hasPersistedAuditDifference = (
      persisted.driverActionAudits ?? []
    ).some(
      (entry) =>
        !localAuditKeys.has(
          `${entry.offerEpoch}::${entry.driverId}::${entry.action}::${entry.auditId}::${entry.requestId}::${entry.actionName}`,
        ),
    );
    const persistedAuditCount = persisted.driverActionAudits?.length ?? 0;
    const localAuditCount = local.driverActionAudits?.length ?? 0;

    const uncertainProgressed =
      this.isMirrorWriteAckUncertain(local) &&
      this.hasPersistedProgressedBeyondUncertainBaseline(
        local,
        persisted,
        localEpoch,
        persistedEpoch,
      );
    const shouldAdoptPersisted =
      uncertainProgressed ||
      (!this.isMirrorWriteAckUncertain(local) &&
        (persistedEpoch > localEpoch ||
          (persistedEpoch === localEpoch &&
            (persistedAuditCount > localAuditCount ||
              hasPersistedAuditDifference ||
              persisted.updatedAt > local.updatedAt ||
              (persisted.updatedAt >= local.updatedAt &&
                (persisted.status !== local.status ||
                  persisted.acceptedDriverId !== local.acceptedDriverId ||
                  persisted.lastNativeStatus !== local.lastNativeStatus ||
                  (persisted.lastSyncError?.failedAt ?? null) !==
                    (local.lastSyncError?.failedAt ?? null) ||
                  (persisted.lastSyncError?.nativeStatus ?? null) !==
                    (local.lastSyncError?.nativeStatus ?? null) ||
                  persisted.reconciliationJob?.status !==
                    local.reconciliationJob?.status ||
                  persisted.reconciliationJob?.reconciliationJobId !==
                    local.reconciliationJob?.reconciliationJobId ||
                  persisted.manualFallback.required !==
                    local.manualFallback.required ||
                  persisted.manualFallback.reason !==
                    local.manualFallback.reason ||
                  persisted.manualFallback.notes !==
                    local.manualFallback.notes ||
                  persisted.manualFallback.requestedAt !==
                    local.manualFallback.requestedAt ||
                  ((persisted as ForwardedOrderRecordWithNativeOrder)
                    .reconciliationJobHistory?.length ?? 0) !==
                    ((local as ForwardedOrderRecordWithNativeOrder)
                      .reconciliationJobHistory?.length ?? 0) ||
                  JSON.stringify(
                    (persisted as ForwardedOrderRecordWithNativeOrder)
                      .nativeEventOrderState ?? null,
                  ) !==
                    JSON.stringify(
                      (local as ForwardedOrderRecordWithNativeOrder)
                        .nativeEventOrderState ?? null,
                    ) ||
                  !this.areStringArraysEqual(
                    persisted.candidateDriverIds,
                    local.candidateDriverIds,
                  ) ||
                  !this.areAcceptRelayClaimsEqual(
                    persisted.acceptRelayClaim,
                    local.acceptRelayClaim,
                  ) ||
                  !this.areAcceptRelayClaimMapsEqual(
                    persisted.acceptRelayClaims,
                    local.acceptRelayClaims,
                  )))))));

    if (shouldAdoptPersisted) {
      const adopted = this.cloneOrder({
        ...persisted,
        offerEpoch: Math.max(persistedEpoch, localEpoch),
        ...(mergedAudits ? { driverActionAudits: mergedAudits } : {}),
      });
      this.commitOrder(adopted);
      this.hydrateOrderAuditState(adopted);
      return adopted;
    }

    if (mergedAudits && mergedAudits.length > localAuditCount) {
      const mergedLocal = this.cloneOrder({
        ...local,
        offerEpoch: Math.max(persistedEpoch, localEpoch),
        driverActionAudits: mergedAudits,
      });
      this.commitOrder(mergedLocal);
      this.hydrateOrderAuditState(mergedLocal);
      return mergedLocal;
    }

    return local;
  }

  private areStringArraysEqual(
    left: readonly string[],
    right: readonly string[],
  ): boolean {
    if (left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) {
        return false;
      }
    }
    return true;
  }

  private areAcceptRelayClaimsEqual(
    left: ForwardedOrderRecord["acceptRelayClaim"],
    right: ForwardedOrderRecord["acceptRelayClaim"],
  ): boolean {
    if (!left && !right) {
      return true;
    }
    if (!left || !right) {
      return false;
    }
    return (
      left.offerEpoch === right.offerEpoch &&
      left.driverId === right.driverId &&
      left.requestId === right.requestId &&
      left.instanceId === right.instanceId &&
      (left.claimId ?? null) === (right.claimId ?? null) &&
      (left.state ?? "claimed") === (right.state ?? "claimed") &&
      (left.dispatchedAt ?? null) === (right.dispatchedAt ?? null) &&
      left.claimedAt === right.claimedAt
    );
  }

  private areAcceptRelayClaimMapsEqual(
    left: ForwardedOrderRecord["acceptRelayClaims"],
    right: ForwardedOrderRecord["acceptRelayClaims"],
  ): boolean {
    const leftEntries = Object.entries(left ?? {});
    const rightEntries = Object.entries(right ?? {});
    if (leftEntries.length !== rightEntries.length) {
      return false;
    }
    for (const [driverId, leftClaim] of leftEntries) {
      if (
        !this.areAcceptRelayClaimsEqual(leftClaim, right?.[driverId] ?? null)
      ) {
        return false;
      }
    }
    return true;
  }

  private hydrateOrderAuditState(order: ForwardedOrderRecord): void {
    const restoredEpoch = this.resolveRestoredOfferEpoch(order);
    if (restoredEpoch > 0) {
      this.orderOfferEpochs.set(order.mirrorOrderId, restoredEpoch);
    }
    const existingAcceptEntry = this.orderAcceptRequestIds.get(
      order.mirrorOrderId,
    );
    if (
      existingAcceptEntry &&
      (existingAcceptEntry.offerEpoch !== restoredEpoch ||
        order.acceptedDriverId !== existingAcceptEntry.driverId)
    ) {
      this.orderAcceptRequestIds.delete(order.mirrorOrderId);
    }
    for (const binding of order.driverActionAudits ?? []) {
      this.driverActionAudits.set(
        `${order.mirrorOrderId}::${binding.offerEpoch}::${binding.driverId}::${binding.action}`,
        {
          auditId: binding.auditId,
          requestId: binding.requestId,
          actionName: binding.actionName,
          driverId: binding.driverId,
          offerEpoch: binding.offerEpoch,
          ...(binding.actorType !== undefined
            ? { actorType: binding.actorType }
            : {}),
          ...(binding.tenantId !== undefined
            ? { tenantId: binding.tenantId }
            : {}),
          ...(binding.createdAt !== undefined
            ? { createdAt: binding.createdAt }
            : {}),
        },
      );
      if (binding.action === "accept") {
        this.orderAcceptRequestIdsByEpoch.set(
          `${order.mirrorOrderId}::${binding.offerEpoch}::${binding.driverId}`,
          binding.requestId,
        );
        if (
          binding.offerEpoch === restoredEpoch &&
          order.acceptedDriverId === binding.driverId
        ) {
          this.orderAcceptRequestIds.set(order.mirrorOrderId, {
            offerEpoch: binding.offerEpoch,
            driverId: binding.driverId,
            requestId: binding.requestId,
          });
        }
      }
    }
  }

  getOrderOfferEpoch(orderId: string): number {
    return this.orderOfferEpochs.get(orderId) ?? 0;
  }

  // Whether this order is already present in THIS instance's in-memory
  // `forwardedOrders` right now, before any read/discovery call runs. Lets a
  // caller distinguish "genuinely unknown order, epoch 0 means not-yet-
  // discovered" from "known order, epoch 0 (or anything else) is its real
  // last-observed round" -- see `assertDriverCanPerformForwardedAction`'s use.
  hasLocallyKnownForwardedOrder(orderId: string): boolean {
    return this.forwardedOrders.some(
      (order) => order.mirrorOrderId === orderId,
    );
  }

  private recordAcceptRequestId(
    orderId: string,
    offerEpoch: number,
    driverId: string,
    requestId: string,
  ): void {
    this.orderAcceptRequestIds.set(orderId, {
      offerEpoch,
      driverId,
      requestId,
    });
    this.orderAcceptRequestIdsByEpoch.set(
      `${orderId}::${offerEpoch}::${driverId}`,
      requestId,
    );
  }

  getDriverActionAudit(
    orderId: string,
    driverId: string,
    action: "accept" | "reject",
    expectedOfferEpoch?: number,
  ) {
    const offerEpoch =
      expectedOfferEpoch ?? this.orderOfferEpochs.get(orderId) ?? 0;
    const cached = this.driverActionAudits.get(
      `${orderId}::${offerEpoch}::${driverId}::${action}`,
    );
    if (cached) {
      return cached;
    }
    const order = this.forwardedOrders.find(
      (candidate) => candidate.mirrorOrderId === orderId,
    );
    const persisted = order?.driverActionAudits?.find(
      (entry) =>
        entry.offerEpoch === offerEpoch &&
        entry.driverId === driverId &&
        entry.action === action,
    );
    if (!persisted) {
      return null;
    }
    return {
      auditId: persisted.auditId,
      requestId: persisted.requestId,
      actionName: persisted.actionName,
      driverId: persisted.driverId,
      offerEpoch: persisted.offerEpoch,
      ...(persisted.actorType !== undefined
        ? { actorType: persisted.actorType }
        : {}),
      ...(persisted.tenantId !== undefined
        ? { tenantId: persisted.tenantId }
        : {}),
      ...(persisted.createdAt !== undefined
        ? { createdAt: persisted.createdAt }
        : {}),
    };
  }

  private buildForwardedDriverAuditId(input: {
    actionName: string;
    resourceId: string;
    driverId: string;
    offerEpoch: number;
    requestId: string;
  }): string {
    return generateDeterministicUuid(
      "audit_log",
      `forwarder:${input.actionName}:forwarded_order:${input.resourceId}:${input.driverId}:epoch:${input.offerEpoch}:${input.requestId}`,
    );
  }

  private recordDriverActionAudit(
    orderId: string,
    offerEpoch: number,
    driverId: string,
    action: "accept" | "reject",
    auditLog: Pick<AuditLogRecord, "auditId" | "requestId" | "actionName"> &
      Partial<Pick<AuditLogRecord, "actorType" | "tenantId" | "createdAt">>,
  ): void {
    this.driverActionAudits.set(
      `${orderId}::${offerEpoch}::${driverId}::${action}`,
      {
        auditId: auditLog.auditId,
        requestId: auditLog.requestId,
        actionName: auditLog.actionName,
        driverId,
        offerEpoch,
        ...(auditLog.actorType !== undefined
          ? { actorType: auditLog.actorType }
          : {}),
        ...(auditLog.tenantId !== undefined
          ? { tenantId: auditLog.tenantId }
          : {}),
        ...(auditLog.createdAt !== undefined
          ? { createdAt: auditLog.createdAt }
          : {}),
      },
    );
  }

  getCanonicalAcceptRequestId(
    orderId: string,
    driverId: string,
    expectedOfferEpoch?: number,
  ): string | null {
    if (expectedOfferEpoch !== undefined) {
      const entry = this.orderAcceptRequestIds.get(orderId);
      if (
        entry &&
        entry.offerEpoch === expectedOfferEpoch &&
        entry.driverId === driverId
      ) {
        return entry.requestId;
      }
      return (
        this.orderAcceptRequestIdsByEpoch.get(
          `${orderId}::${expectedOfferEpoch}::${driverId}`,
        ) ?? null
      );
    }
    const entry = this.orderAcceptRequestIds.get(orderId);
    if (!entry) return null;
    const currentEpoch = this.orderOfferEpochs.get(orderId) ?? 0;
    if (entry.offerEpoch !== currentEpoch || entry.driverId !== driverId) {
      return null;
    }
    return entry.requestId;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Bounded poll used by the loser of a cross-instance `claimAcceptRelay`
  // race: waits for the claim holder's commit to land on the canonical row
  // (via the SAME monotonic merge `refreshOrderFromRepository` already
  // uses) instead of calling the adapter itself. Returns `null` if the
  // round moved on (no longer applicable to this call) or the bound was
  // exhausted (the claim holder likely crashed mid-flight); the caller
  // treats either as a retryable failure rather than double-dispatching.
  private async awaitAcceptRelayResolution(
    orderId: string,
    offerEpoch: number,
    driverId: string,
    options?: { attempts?: number; delayMs?: number },
  ): Promise<{
    status: ForwardedOrderStatus;
    acceptedDriverId: string | null;
  } | null> {
    const attempts = options?.attempts ?? 40;
    const delayMs = options?.delayMs ?? 50;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const fresh = this.isRepositoryReadbackEnabled()
        ? await this.refreshOrderFromRepository(orderId)
        : this.requireOrder(orderId);
      if ((this.orderOfferEpochs.get(orderId) ?? 0) !== offerEpoch) {
        return null;
      }
      if (
        fresh.status !== "broadcasted" ||
        !fresh.candidateDriverIds.includes(driverId)
      ) {
        return {
          status: fresh.status,
          acceptedDriverId: fresh.acceptedDriverId,
        };
      }
      await this.sleep(delayMs);
    }
    return null;
  }

  relayDriverAccept(
    orderId: string,
    command: RelayDriverAcceptCommand,
    requestId?: string,
    expectedOfferEpoch?: number,
  ) {
    return this.relayDriverAcceptForOffer(
      "direct",
      orderId,
      command,
      requestId,
      expectedOfferEpoch,
    );
  }

  private findInFlightAccept(
    order: ForwardedOrderRecord,
    driverId: string,
    offerEpoch: number,
  ) {
    if (
      (order.status !== "broadcasted" &&
        order.status !== "accept_pending" &&
        order.status !== "sync_failed") ||
      this.resolveRestoredOfferEpoch(order) !== offerEpoch ||
      !this.isForwardedOrderVisibleToDriver(order, driverId)
    ) {
      return undefined;
    }
    const relay = this.inFlightDriverAcceptRelays.get(
      JSON.stringify([order.mirrorOrderId, driverId]),
    );
    return relay?.offerEpoch === offerEpoch ? relay.promise : undefined;
  }

  private assertPendingAcceptReceipt(
    order: ForwardedOrderRecord,
    driverId: string,
    offerEpoch: number,
  ): void {
    const receipt = order.driverActionAudits?.find(
      (entry) =>
        entry.action === "accept" &&
        entry.driverId === driverId &&
        entry.offerEpoch === offerEpoch,
    );
    if (
      order.acceptedDriverId !== driverId ||
      this.resolveRestoredOfferEpoch(order) !== offerEpoch ||
      receipt?.actionName !== "relay_driver_accept" ||
      typeof receipt.auditId !== "string" ||
      !receipt.auditId.trim() ||
      typeof receipt.requestId !== "string" ||
      !receipt.requestId.trim()
    ) {
      throw this.acceptRequiresBroadcast(order);
    }
  }

  private acceptRequiresBroadcast(order: ForwardedOrderRecord) {
    return new ApiRequestError(
      HttpStatus.CONFLICT,
      "FORWARDED_ORDER_NOT_BROADCASTED",
      "Forwarded order must be broadcasted before local accept relay.",
      { orderId: order.mirrorOrderId, status: order.status },
    );
  }

  private async relayDriverAcceptForOffer(
    source: "driver_accept" | "direct",
    orderId: string,
    command: RelayDriverAcceptCommand,
    requestId?: string,
    expectedOfferEpoch?: number,
  ) {
    const forwardedOrder = this.isRepositoryReadbackEnabled()
      ? await this.refreshOrderFromRepository(orderId)
      : this.requireOrder(orderId);
    const currentOfferEpoch =
      expectedOfferEpoch ??
      this.orderOfferEpochs.get(orderId) ??
      this.resolveRestoredOfferEpoch(forwardedOrder);
    if (expectedOfferEpoch !== undefined) {
      this.assertOfferEpochMatchesOrThrow(
        forwardedOrder,
        command.driverId,
        expectedOfferEpoch,
      );
    }
    // Only the driver action already saw a visible broadcast for this round.
    // A direct relay still requires a live broadcast, even with an epoch.
    if (source === "driver_accept" || forwardedOrder.status === "broadcasted") {
      const existing = this.findInFlightAccept(
        forwardedOrder,
        command.driverId,
        currentOfferEpoch,
      );
      if (existing) return existing;
    }
    if (
      source === "driver_accept" &&
      forwardedOrder.status === "accept_pending"
    ) {
      this.assertPendingAcceptReceipt(
        forwardedOrder,
        command.driverId,
        currentOfferEpoch,
      );
      // The writer has already cleaned up its promise. The caller still
      // re-reads the order and checks the epoch, driver and durable ACK.
      return {
        status: forwardedOrder.status,
        acceptedDriverId: forwardedOrder.acceptedDriverId,
      };
    }
    if (forwardedOrder.status !== "broadcasted") {
      throw this.acceptRequiresBroadcast(forwardedOrder);
    }

    const effectiveRequestId = requestId?.trim() || randomUUID();
    const relayPromise = (async () => {
      const operatorContext =
        this.extractForwardedOperatorContext(forwardedOrder);
      if (
        operatorContext.hasOperatorContext &&
        typeof this.regulatoryRegistryService
          .evaluateVehicleOperatorExclusivity === "function"
      ) {
        if (operatorContext.operatingAuthorizationId) {
          await this.regulatoryRegistryService.prepareOperatingAuthorizationOperator?.(
            operatorContext.operatingAuthorizationId,
          );
        }
        const pairedVehicles =
          typeof this.regulatoryRegistryService.listSupplyPairs === "function"
            ? this.regulatoryRegistryService
                .listSupplyPairs()
                .filter((pair) => pair.driverId === command.driverId)
            : [];
        for (const pair of pairedVehicles) {
          const decision =
            this.regulatoryRegistryService.evaluateVehicleOperatorExclusivity(
              pair.vehicleId,
              {
                requestingOperatorId: operatorContext.requestingOperatorId,
                operatingAuthorizationId:
                  operatorContext.operatingAuthorizationId,
                auditRefusal: true,
                ...(effectiveRequestId
                  ? { requestId: effectiveRequestId }
                  : {}),
              },
            );
          if (!decision.allowed) {
            throw new ApiRequestError(
              HttpStatus.CONFLICT,
              decision.reasonCode === "exclusivity_other_operator"
                ? "FORWARDER_VEHICLE_EXCLUSIVITY_OTHER_OPERATOR"
                : "FORWARDER_VEHICLE_EXCLUSIVITY_OPERATOR_UNBOUND",
              decision.reasonCode === "exclusivity_other_operator"
                ? "Driver paired vehicle is exclusively bound to another operator."
                : "Driver paired vehicle exclusivity declaration is not yet bound to an operator ID.",
              {
                orderId,
                driverId: command.driverId,
                vehicleId: pair.vehicleId,
                reasonCode: decision.reasonCode,
                reasonCodes: decision.reasonCode ? [decision.reasonCode] : [],
                requestingOperatorId: decision.requestingOperatorId,
                boundOperatorId: decision.boundOperatorId,
                evaluatedAt: decision.evaluatedAt,
              },
            );
          }
        }
      }
      if (!forwardedOrder.candidateDriverIds.includes(command.driverId)) {
        throw new ApiRequestError(
          HttpStatus.BAD_REQUEST,
          "FORWARDER_DRIVER_NOT_ELIGIBLE",
          "Driver is not part of the local forwarded candidate set.",
          {
            orderId,
            driverId: command.driverId,
          },
        );
      }

      const latestBeforeRelay = this.isRepositoryReadbackEnabled()
        ? await this.refreshOrderFromRepository(orderId)
        : this.requireOrder(orderId);
      this.assertOfferEpochMatchesOrThrow(
        latestBeforeRelay,
        command.driverId,
        currentOfferEpoch,
      );
      if (
        latestBeforeRelay.status !== "broadcasted" ||
        !latestBeforeRelay.candidateDriverIds.includes(command.driverId)
      ) {
        return {
          status: latestBeforeRelay.status,
          acceptedDriverId: latestBeforeRelay.acceptedDriverId,
        };
      }
      const presenceOrPromise = this.getDriverPlatformPresence(
        command.driverId,
        latestBeforeRelay.platformCode,
      );
      let presence: PlatformPresenceRecord | null = null;
      let latestAfterPresence = latestBeforeRelay;
      if (
        presenceOrPromise &&
        typeof (presenceOrPromise as PromiseLike<PlatformPresenceRecord | null>)
          .then === "function"
      ) {
        presence = await presenceOrPromise;
        latestAfterPresence = this.isRepositoryReadbackEnabled()
          ? await this.refreshOrderFromRepository(orderId)
          : this.requireOrder(orderId);
        this.assertOfferEpochMatchesOrThrow(
          latestAfterPresence,
          command.driverId,
          currentOfferEpoch,
        );
        if (
          latestAfterPresence.status !== "broadcasted" ||
          !latestAfterPresence.candidateDriverIds.includes(command.driverId)
        ) {
          return {
            status: latestAfterPresence.status,
            acceptedDriverId: latestAfterPresence.acceptedDriverId,
          };
        }
      } else {
        presence = presenceOrPromise as PlatformPresenceRecord | null;
      }
      // Read the order one final time BEFORE the suppression check (rather than
      // after it, as a prior round did): the suppression check below ends by
      // freshly reloading `assertDriverAcceptMatchingSuppressionClear`'s backing
      // cache from the registry repository, and `isDriverAcceptMatchingSuppressedNow`
      // right after it reads that SAME just-reloaded in-memory cache with no
      // intervening `await`. Any order re-read placed *between* the suppression
      // reload and the `isSuppressed` check reopens the exact race this guards
      // against: another instance could activate a suppression during that gap,
      // after which this instance's cache is stale again by the time it actually
      // decides. Ordering it this way means the only state read after the final
      // suppression reload is the synchronous in-memory cache itself.
      const latestAfterSuppression = this.isRepositoryReadbackEnabled()
        ? await this.refreshOrderFromRepository(orderId)
        : this.requireOrder(orderId);
      this.assertOfferEpochMatchesOrThrow(
        latestAfterSuppression,
        command.driverId,
        currentOfferEpoch,
      );
      if (
        latestAfterSuppression.status !== "broadcasted" ||
        !latestAfterSuppression.candidateDriverIds.includes(command.driverId)
      ) {
        return {
          status: latestAfterSuppression.status,
          acceptedDriverId: latestAfterSuppression.acceptedDriverId,
        };
      }
      const suppressionCheck = this.assertDriverAcceptMatchingSuppressionClear(
        latestAfterSuppression,
        command.driverId,
      );
      if (
        suppressionCheck &&
        typeof (suppressionCheck as PromiseLike<unknown>).then === "function"
      ) {
        await suppressionCheck;
      }
      // A FREE (synchronous, in-memory-only) re-check right after the
      // suppression reload resolves, with NO further await before it: a
      // same-process native-status sync (e.g. `syncNativeStatus`) racing
      // this exact await window commits straight into `this.forwardedOrders`
      // and must still be caught here, but re-reading it through another
      // repository round-trip (as a prior round did) would reopen the gap
      // `isDriverAcceptMatchingSuppressedNow` below needs to stay closed:
      // another instance's suppression write landing during THAT round-trip
      // would go undetected by the cache this already reloaded. Reading the
      // local in-memory copy instead costs no additional async gap.
      let finalOrderState = this.requireOrder(orderId);
      this.assertOfferEpochMatchesOrThrow(
        finalOrderState,
        command.driverId,
        currentOfferEpoch,
      );
      if (
        finalOrderState.status !== "broadcasted" ||
        !finalOrderState.candidateDriverIds.includes(command.driverId)
      ) {
        return {
          status: finalOrderState.status,
          acceptedDriverId: finalOrderState.acceptedDriverId,
        };
      }
      if (
        !this.hasDispatchedAcceptRelayClaim(finalOrderState, command.driverId)
      ) {
        this.assertAcceptDescriptorEnabledOrThrow(
          finalOrderState,
          command.driverId,
          presence,
        );
        const syncPresence = this.getDriverPlatformPresenceSnapshotSync(
          command.driverId,
          finalOrderState.platformCode,
        );
        if (syncPresence !== undefined) {
          this.assertAcceptDescriptorEnabledOrThrow(
            finalOrderState,
            command.driverId,
            syncPresence,
          );
        }
      }

      if (this.isRepositoryReadbackEnabled() && this.forwarderRepository) {
        // `inFlightDriverAcceptRelays` above only dedupes concurrent calls
        // within THIS process; any competing caller (cross-instance or
        // same-process) must acquire an exclusive persisted claim with a
        // unique `claimId` before calling the platform adapter.
        const claimId = randomUUID();
        const claimOutcome = await this.forwarderRepository.claimAcceptRelay({
          mirrorOrderId: orderId,
          offerEpoch: currentOfferEpoch,
          driverId: command.driverId,
          requestId: effectiveRequestId,
          instanceId: this.instanceId,
          claimId,
        });
        if (claimOutcome !== "acquired") {
          await this.refreshOrderFromRepository(orderId);
          const { earlyReturn } = this.resolveStaleRelayState(
            orderId,
            command.driverId,
            currentOfferEpoch,
          );
          if (earlyReturn) {
            return earlyReturn;
          }
          if (claimOutcome === "held_by_other") {
            const resolved = await this.awaitAcceptRelayResolution(
              orderId,
              currentOfferEpoch,
              command.driverId,
            );
            if (resolved) {
              return resolved;
            }
            const postWaitState = this.resolveStaleRelayState(
              orderId,
              command.driverId,
              currentOfferEpoch,
            );
            if (postWaitState.earlyReturn) {
              return postWaitState.earlyReturn;
            }
          }
          throw new ApiRequestError(
            HttpStatus.BAD_GATEWAY,
            "FORWARDER_ACCEPT_RELAY_FAILED",
            "Another instance's accept relay claim did not resolve in time; retry.",
            { orderId, driverId: command.driverId },
            true,
          );
        }

        const releaseOwnClaim = (executor?: Pick<DatabaseService, "query">) =>
          this.forwarderRepository!.releaseAcceptRelayClaim(
            {
              mirrorOrderId: orderId,
              offerEpoch: currentOfferEpoch,
              driverId: command.driverId,
              instanceId: this.instanceId,
              claimId,
            },
            executor,
          );
        const ownsCurrentClaim = (order: ForwardedOrderRecord): boolean => {
          const activeClaim = this.getAcceptRelayClaimForDriver(
            order,
            command.driverId,
          );
          return Boolean(
            activeClaim &&
            activeClaim.claimId === claimId &&
            activeClaim.instanceId === this.instanceId &&
            activeClaim.offerEpoch === currentOfferEpoch &&
            activeClaim.driverId === command.driverId,
          );
        };

        let noAdapterFound = false;
        let claimDispatched = false;
        let claimAlreadyLost = false;

        try {
          const txOutcome = await this.forwarderRepository.withTransaction<
            | {
                kind: "dispatched";
                order: ForwardedOrderRecord;
              }
            | {
                kind: "earlyReturn";
                result: {
                  status: ForwardedOrderStatus;
                  acceptedDriverId: string | null;
                };
              }
            | {
                kind: "noAdapter";
                order: ForwardedOrderRecord;
              }
            | {
                kind: "error";
                error: unknown;
              }
          >(async (executor) => {
            await executor.query(
              "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
              [command.driverId],
            );
            this.assertNoOwnedTrip(
              command.driverId,
              await lockAndCheckOwnedTrip(executor, command.driverId),
            );
            await this.getDriverPlatformPresence(
              command.driverId,
              forwardedOrder.platformCode,
              { executor, lock: true },
            );
            const txOrder = await this.forwarderRepository!.findOrderByMirrorId(
              orderId,
              executor,
              true,
            );
            if (!txOrder) {
              claimAlreadyLost = true;
              return {
                kind: "error",
                error: new ApiRequestError(
                  HttpStatus.BAD_GATEWAY,
                  "FORWARDER_ACCEPT_RELAY_FAILED",
                  "Authoritative forwarded order state could not be confirmed before dispatch; retry.",
                  { orderId, driverId: command.driverId },
                  true,
                ),
              };
            }
            const txEpoch = this.resolveRestoredOfferEpoch(txOrder);
            if (txEpoch !== currentOfferEpoch) {
              claimAlreadyLost = true;
              if (
                !txOrder.candidateDriverIds.includes(command.driverId) &&
                txOrder.acceptedDriverId !== command.driverId
              ) {
                return {
                  kind: "error",
                  error: this.driverTaskViewNotFound(orderId),
                };
              }
              return {
                kind: "error",
                error: new ApiRequestError(
                  HttpStatus.CONFLICT,
                  "FORWARDED_OFFER_SUPERSEDED",
                  "Forwarded offer was re-dispatched while local action was in flight.",
                  {
                    orderId,
                    driverId: command.driverId,
                    offerEpoch: currentOfferEpoch,
                    currentOfferEpoch: txEpoch,
                  },
                ),
              };
            }
            if (
              txOrder.status !== "broadcasted" ||
              !txOrder.candidateDriverIds.includes(command.driverId)
            ) {
              if (ownsCurrentClaim(txOrder)) {
                await releaseOwnClaim(executor);
              } else {
                claimAlreadyLost = true;
              }
              return {
                kind: "earlyReturn",
                result: {
                  status: txOrder.status,
                  acceptedDriverId: txOrder.acceptedDriverId,
                },
              };
            }
            if (!ownsCurrentClaim(txOrder)) {
              claimAlreadyLost = true;
              return {
                kind: "error",
                error: new ApiRequestError(
                  HttpStatus.BAD_GATEWAY,
                  "FORWARDER_ACCEPT_RELAY_FAILED",
                  "Accept relay claim ownership could not be confirmed before dispatch; retry.",
                  { orderId, driverId: command.driverId },
                  true,
                ),
              };
            }
            try {
              const suppressionCheck =
                this.assertDriverAcceptMatchingSuppressionClear(
                  txOrder,
                  command.driverId,
                  executor,
                );
              if (
                suppressionCheck &&
                typeof (suppressionCheck as PromiseLike<unknown>).then ===
                  "function"
              ) {
                await suppressionCheck;
              }
              const postLockPresence = await this.getDriverPlatformPresence(
                command.driverId,
                txOrder.platformCode,
                { executor, lock: false },
              );
              this.assertAcceptDescriptorEnabledOrThrow(
                txOrder,
                command.driverId,
                postLockPresence,
              );
            } catch (validationError) {
              await releaseOwnClaim(executor);
              return { kind: "error", error: validationError };
            }
            if (!this.findAdapter(txOrder.platformCode)) {
              await releaseOwnClaim(executor);
              return { kind: "noAdapter", order: txOrder };
            }
            const dispatchedOrder =
              await this.forwarderRepository!.markAcceptRelayDispatched(
                {
                  mirrorOrderId: orderId,
                  offerEpoch: currentOfferEpoch,
                  driverId: command.driverId,
                  instanceId: this.instanceId,
                  claimId,
                  dispatchedAt: new Date().toISOString(),
                },
                executor,
              );
            if (!dispatchedOrder) {
              claimAlreadyLost = true;
              return {
                kind: "error",
                error: new ApiRequestError(
                  HttpStatus.BAD_GATEWAY,
                  "FORWARDER_ACCEPT_RELAY_FAILED",
                  "Forwarded order eligibility or accept relay claim changed before dispatch; retry.",
                  { orderId, driverId: command.driverId },
                  true,
                ),
              };
            }
            return { kind: "dispatched", order: dispatchedOrder };
          });

          if (txOutcome.executed) {
            if (txOutcome.value.kind === "earlyReturn") {
              return txOutcome.value.result;
            }
            if (txOutcome.value.kind === "error") {
              throw txOutcome.value.error;
            }
            if (txOutcome.value.kind === "noAdapter") {
              finalOrderState = this.mergePersistedOrderState(
                this.requireOrder(orderId),
                txOutcome.value.order,
              );
              noAdapterFound = true;
            } else {
              claimDispatched = true;
              finalOrderState = this.mergePersistedOrderState(
                this.requireOrder(orderId),
                txOutcome.value.order,
              );
            }
          } else {
            await this.refreshOrderFromRepository(orderId);
            const mirrorBeforeChecks =
              await this.forwarderRepository.findOrderByMirrorId(orderId);
            if (!mirrorBeforeChecks) {
              claimAlreadyLost = true;
              throw new ApiRequestError(
                HttpStatus.BAD_GATEWAY,
                "FORWARDER_ACCEPT_RELAY_FAILED",
                "Authoritative forwarded order state could not be confirmed before dispatch; retry.",
                { orderId, driverId: command.driverId },
                true,
              );
            }
            const mergedBeforeChecks = this.mergePersistedOrderState(
              this.requireOrder(orderId),
              mirrorBeforeChecks,
            );
            const preCheckRelay = this.resolveStaleRelayState(
              orderId,
              command.driverId,
              currentOfferEpoch,
            );
            if (preCheckRelay.earlyReturn) {
              if (!ownsCurrentClaim(mirrorBeforeChecks)) {
                claimAlreadyLost = true;
              } else {
                await releaseOwnClaim();
              }
              return preCheckRelay.earlyReturn;
            }
            if (!ownsCurrentClaim(mirrorBeforeChecks)) {
              claimAlreadyLost = true;
              throw new ApiRequestError(
                HttpStatus.BAD_GATEWAY,
                "FORWARDER_ACCEPT_RELAY_FAILED",
                "Accept relay claim ownership could not be confirmed before dispatch; retry.",
                { orderId, driverId: command.driverId },
                true,
              );
            }
            const suppressionCheck =
              this.assertDriverAcceptMatchingSuppressionClear(
                mergedBeforeChecks,
                command.driverId,
              );
            if (
              suppressionCheck &&
              typeof (suppressionCheck as PromiseLike<unknown>).then ===
                "function"
            ) {
              await suppressionCheck;
            }
            const finalPresence = await this.getDriverPlatformPresence(
              command.driverId,
              mergedBeforeChecks.platformCode,
            );
            this.assertAcceptDescriptorEnabledOrThrow(
              mergedBeforeChecks,
              command.driverId,
              finalPresence,
            );
            if (!this.findAdapter(mergedBeforeChecks.platformCode)) {
              await releaseOwnClaim();
              finalOrderState = mergedBeforeChecks;
              noAdapterFound = true;
            } else {
              this.assertNoOwnedTrip(command.driverId);
              const dispatchedOrder =
                await this.forwarderRepository.markAcceptRelayDispatched({
                  mirrorOrderId: orderId,
                  offerEpoch: currentOfferEpoch,
                  driverId: command.driverId,
                  instanceId: this.instanceId,
                  claimId,
                  dispatchedAt: new Date().toISOString(),
                });
              if (!dispatchedOrder) {
                const latestMirror =
                  await this.forwarderRepository.findOrderByMirrorId(orderId);
                if (latestMirror) {
                  this.mergePersistedOrderState(
                    this.requireOrder(orderId),
                    latestMirror,
                  );
                }
                if (!latestMirror || !ownsCurrentClaim(latestMirror)) {
                  claimAlreadyLost = true;
                }
                const postDispatchCasCheck = this.resolveStaleRelayState(
                  orderId,
                  command.driverId,
                  currentOfferEpoch,
                );
                if (postDispatchCasCheck.earlyReturn) {
                  if (!claimAlreadyLost) {
                    await releaseOwnClaim();
                  }
                  return postDispatchCasCheck.earlyReturn;
                }
                throw new ApiRequestError(
                  HttpStatus.BAD_GATEWAY,
                  "FORWARDER_ACCEPT_RELAY_FAILED",
                  "Forwarded order eligibility or accept relay claim changed before dispatch; retry.",
                  { orderId, driverId: command.driverId },
                  true,
                );
              }
              claimDispatched = true;
              finalOrderState = this.mergePersistedOrderState(
                this.requireOrder(orderId),
                dispatchedOrder,
              );
            }
          }
        } catch (error) {
          if (!claimDispatched && !claimAlreadyLost && !noAdapterFound) {
            await releaseOwnClaim();
          }
          throw error;
        }
      } else {
        const applyMemoryPreDispatch = () => {
          const latest = this.requireOrder(orderId);
          this.assertOfferEpochMatchesOrThrow(
            latest,
            command.driverId,
            currentOfferEpoch,
          );
          if (
            latest.status !== "broadcasted" ||
            !latest.candidateDriverIds.includes(command.driverId)
          ) {
            return {
              kind: "earlyReturn" as const,
              result: {
                status: latest.status,
                acceptedDriverId: latest.acceptedDriverId,
              },
            };
          }
          if (this.hasDispatchedAcceptRelayClaim(latest, command.driverId)) {
            throw new ApiRequestError(
              HttpStatus.BAD_GATEWAY,
              "FORWARDER_ACCEPT_RELAY_FAILED",
              "Another accept relay dispatch is already in flight for this driver; retry.",
              { orderId, driverId: command.driverId },
              true,
            );
          }
          this.assertAcceptDescriptorEnabledOrThrow(
            latest,
            command.driverId,
            presence,
          );
          const syncPresence = this.getDriverPlatformPresenceSnapshotSync(
            command.driverId,
            latest.platformCode,
          );
          if (syncPresence !== undefined) {
            this.assertAcceptDescriptorEnabledOrThrow(
              latest,
              command.driverId,
              syncPresence,
            );
          }
          if (!this.findAdapter(latest.platformCode)) {
            return { kind: "noAdapter" as const, order: latest };
          }
          this.assertNoOwnedTrip(command.driverId);
          const draft = this.cloneOrder(latest);
          const dispatchedAt = new Date().toISOString();
          draft.acceptRelayClaims = {
            ...(draft.acceptRelayClaims ?? {}),
            [command.driverId]: {
              offerEpoch: currentOfferEpoch,
              driverId: command.driverId,
              requestId: effectiveRequestId,
              instanceId: this.instanceId,
              claimId: randomUUID(),
              state: "dispatched",
              claimedAt: dispatchedAt,
              dispatchedAt,
            },
          };
          draft.updatedAt = this.nextMonotonicUpdatedAt(latest);
          this.commitOrder(draft);
          return { kind: "dispatched" as const, order: draft };
        };
        const memoryPreDispatch =
          (this.activeOrderLockCount.get(orderId) ?? 0) === 0
            ? applyMemoryPreDispatch()
            : await this.withLock(orderId, async () =>
                applyMemoryPreDispatch(),
              );
        if (memoryPreDispatch.kind === "earlyReturn") {
          return memoryPreDispatch.result;
        }
        finalOrderState = memoryPreDispatch.order;
      }

      const assertRelayOfferEpochLocked = (locked: ForwardedOrderRecord) => {
        this.assertOfferEpochMatchesOrThrow(
          locked,
          command.driverId,
          currentOfferEpoch,
        );
      };
      const shouldSkipRelayFailureOnLockedRow = (
        locked: ForwardedOrderRecord,
      ) =>
        locked.status !== "broadcasted" ||
        locked.acceptedDriverId !== null ||
        !locked.candidateDriverIds.includes(command.driverId);

      const adapter = this.findAdapter(finalOrderState.platformCode);
      if (!adapter) {
        return this.withLock(orderId, async () => {
          if (this.isRepositoryReadbackEnabled()) {
            await this.refreshOrderFromRepository(orderId);
          }
          const { fresh, earlyReturn } = this.resolveStaleRelayState(
            orderId,
            command.driverId,
            currentOfferEpoch,
          );
          if (earlyReturn) {
            return earlyReturn;
          }
          const draft = this.cloneOrder(fresh);
          const {
            order: failedOrder,
            persisted,
            skipped,
          } = await this.markSyncFailed(
            draft,
            {
              errorCode: "FORWARDER_ADAPTER_UNAVAILABLE",
              errorMessage:
                "No forwarder adapter is registered for the platform accept relay.",
              retryable: false,
              manualFallbackReason:
                "Dispatch must confirm the final platform state manually before re-offer.",
            },
            effectiveRequestId,
            command.driverId,
            currentOfferEpoch,
            true,
            undefined,
            undefined,
            assertRelayOfferEpochLocked,
            undefined,
            undefined,
            shouldSkipRelayFailureOnLockedRow,
          );
          if (skipped) {
            return {
              status: failedOrder.status,
              acceptedDriverId: failedOrder.acceptedDriverId,
            };
          }
          this.recordAcceptRequestId(
            orderId,
            currentOfferEpoch,
            command.driverId,
            effectiveRequestId,
          );
          throw new ApiRequestError(
            HttpStatus.SERVICE_UNAVAILABLE,
            "FORWARDER_ADAPTER_UNAVAILABLE",
            "Forwarder adapter is unavailable for local accept relay.",
            {
              orderId,
              platformCode: failedOrder.platformCode,
              reconciliationJobId:
                failedOrder.reconciliationJob?.reconciliationJobId ?? null,
              persisted,
            },
            true,
          );
        });
      }

      // Deliberately outside the order lock: this is a potentially slow
      // external call and must never block other commands (in particular a
      // native authority sync) on this same order while it is in flight. Any
      // staleness this creates is re-checked immediately below, inside the
      // lock, right before this relay's own mutation would be committed.
      let adapterAcknowledged = true;
      let adapterError: unknown = null;
      try {
        const adapterResult = await adapter.accept({
          externalOrderId: finalOrderState.externalOrderId,
          driverId: command.driverId,
          payload: {
            mirrorOrderId: finalOrderState.mirrorOrderId,
            platformCode: finalOrderState.platformCode,
          },
        });

        if (!adapterResult.acknowledged) {
          throw new Error(
            adapterResult.detail ?? "adapter did not acknowledge",
          );
        }
      } catch (error) {
        adapterAcknowledged = false;
        adapterError = error;
      }

      if (!adapterAcknowledged) {
        return this.withLock(orderId, async () => {
          if (this.isRepositoryReadbackEnabled()) {
            await this.refreshOrderFromRepository(orderId);
          }
          const { fresh, earlyReturn } = this.resolveStaleRelayState(
            orderId,
            command.driverId,
            currentOfferEpoch,
          );
          if (earlyReturn) {
            return earlyReturn;
          }

          const errorMessage =
            adapterError instanceof Error
              ? adapterError.message
              : String(adapterError);
          const draft = this.cloneOrder(fresh);
          const {
            order: failedOrder,
            persisted,
            skipped,
          } = await this.markSyncFailed(
            draft,
            {
              errorCode: "FORWARDER_ACCEPT_RELAY_FAILED",
              errorMessage,
              retryable: true,
              manualFallbackReason:
                "Dispatch must confirm platform acceptance manually before continuing.",
            },
            effectiveRequestId,
            command.driverId,
            currentOfferEpoch,
            true,
            undefined,
            undefined,
            assertRelayOfferEpochLocked,
            undefined,
            undefined,
            shouldSkipRelayFailureOnLockedRow,
          );
          if (skipped) {
            return {
              status: failedOrder.status,
              acceptedDriverId: failedOrder.acceptedDriverId,
            };
          }
          this.recordAcceptRequestId(
            orderId,
            currentOfferEpoch,
            command.driverId,
            effectiveRequestId,
          );
          throw new ApiRequestError(
            HttpStatus.BAD_GATEWAY,
            "FORWARDER_ACCEPT_RELAY_FAILED",
            "Forwarder accept relay failed; reconciliation and manual fallback are required.",
            {
              orderId,
              platformCode: failedOrder.platformCode,
              reconciliationJobId:
                failedOrder.reconciliationJob?.reconciliationJobId ?? null,
              persisted,
            },
            true,
          );
        });
      }

      return this.withLock(orderId, async () => {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (this.isRepositoryReadbackEnabled()) {
            await this.refreshOrderFromRepository(orderId);
          }
          const current = this.requireOrder(orderId);
          this.assertOfferEpochMatchesOrThrow(
            current,
            command.driverId,
            currentOfferEpoch,
          );
          if (!current.candidateDriverIds.includes(command.driverId)) {
            return {
              status: current.status,
              acceptedDriverId: current.acceptedDriverId,
            };
          }

          const shouldRecordCompetingAcceptPendingAudit =
            current.status === "accept_pending" &&
            this.hasDispatchedAcceptRelayClaimForEpoch(
              current,
              command.driverId,
              currentOfferEpoch,
            ) &&
            !this.getDriverActionAudit(
              orderId,
              command.driverId,
              "accept",
              currentOfferEpoch,
            );

          if (
            current.status !== "broadcasted" &&
            !shouldRecordCompetingAcceptPendingAudit
          ) {
            return {
              status: current.status,
              acceptedDriverId: current.acceptedDriverId,
            };
          }

          if (!this.isRepositoryReadbackEnabled())
            this.assertNoOwnedTrip(command.driverId);
          const draft = this.cloneOrder(current);
          if (!shouldRecordCompetingAcceptPendingAudit) {
            draft.status = "accept_pending";
            draft.acceptedDriverId = command.driverId;
            draft.lastSyncError = null;
            if (!draft.manualFallback.required) {
              draft.manualFallback = {
                ...draft.manualFallback,
                required: false,
              };
            }
          }
          draft.acceptRelayClaim = null;
          draft.acceptRelayClaims =
            this.retainDispatchedAcceptRelayClaimsForEpoch(
              current,
              currentOfferEpoch,
            );
          draft.updatedAt = this.nextMonotonicUpdatedAt(current);
          const auditId = this.buildForwardedDriverAuditId({
            actionName: "relay_driver_accept",
            resourceId: draft.mirrorOrderId,
            driverId: command.driverId,
            offerEpoch: currentOfferEpoch,
            requestId: effectiveRequestId,
          });
          draft.offerEpoch = Math.max(draft.offerEpoch ?? 0, currentOfferEpoch);
          draft.driverActionAudits = this.upsertPersistedDriverActionAudit(
            draft.driverActionAudits,
            {
              auditId,
              requestId: effectiveRequestId,
              actionName: "relay_driver_accept",
              driverId: command.driverId,
              offerEpoch: currentOfferEpoch,
              action: "accept",
              actorType: "ops_user",
              tenantId: null,
              createdAt: draft.updatedAt,
            },
          );
          const adapterHealth = this.updateAdapterHealth(
            draft.platformCode,
            this.buildHealthyAdapterHealthPatch(draft.platformCode, {
              credentialStatus: "valid",
              authStatus: "authenticated",
              rateLimitStatus: "ok",
            }),
          );
          let committed: ForwardedOrderRecord;
          try {
            committed = await this.persistOrFail(
              draft,
              {
                adapterHealth: [{ ...adapterHealth }],
              },
              "relay_driver_accept",
              effectiveRequestId,
              command.driverId,
              currentOfferEpoch,
              attempt < 3 ? current : undefined,
              current,
            );
          } catch (error) {
            if (
              error instanceof ForwardedOrderWriteConflictError &&
              attempt < 3
            ) {
              continue;
            }
            throw error;
          }
          if (committed.acceptedDriverId === command.driverId) {
            this.recordAcceptRequestId(
              orderId,
              currentOfferEpoch,
              command.driverId,
              effectiveRequestId,
            );
          } else {
            this.orderAcceptRequestIdsByEpoch.set(
              `${orderId}::${currentOfferEpoch}::${command.driverId}`,
              effectiveRequestId,
            );
          }
          const auditLog = this.recordAudit(
            {
              actorId: command.driverId,
              actorType: "ops_user",
              tenantId: null,
              moduleName: "forwarder",
              actionName: "relay_driver_accept",
              resourceType: "forwarded_order",
              resourceId: committed.mirrorOrderId,
              auditId,
              newValuesSummary: {
                status: committed.status,
                acceptedDriverId: committed.acceptedDriverId,
              },
            },
            effectiveRequestId,
          );
          this.recordDriverActionAudit(
            committed.mirrorOrderId,
            currentOfferEpoch,
            command.driverId,
            "accept",
            auditLog ?? {
              auditId,
              requestId: effectiveRequestId,
              actionName: "relay_driver_accept",
              actorType: "ops_user",
              tenantId: null,
              createdAt: committed.updatedAt,
            },
          );

          return {
            status: committed.status,
            acceptedDriverId: committed.acceptedDriverId,
          };
        }
        const finalOrder = this.requireOrder(orderId);
        return {
          status: finalOrder.status,
          acceptedDriverId: finalOrder.acceptedDriverId,
        };
      });
    })();

    const relayKey = JSON.stringify([orderId, command.driverId]);
    this.inFlightDriverAcceptRelays.set(relayKey, {
      offerEpoch: currentOfferEpoch,
      requestId: effectiveRequestId,
      promise: relayPromise,
    });
    const cleanupRelay = () => {
      const current = this.inFlightDriverAcceptRelays.get(relayKey);
      if (current?.promise === relayPromise) {
        this.inFlightDriverAcceptRelays.delete(relayKey);
      }
    };
    relayPromise.then(cleanupRelay, cleanupRelay);
    return relayPromise;
  }

  async reportSyncFailure(
    orderId: string,
    command: ForwarderCommandWithOfferEpoch<ReportForwarderSyncFailureCommand>,
    requestId?: string,
  ) {
    const expectedOfferEpoch = this.parseOptionalExpectedOfferEpoch(
      command.expectedOfferEpoch,
    );
    const expectedUpdatedAt = this.parseOptionalExpectedUpdatedAt(
      command.expectedUpdatedAt,
    );
    const assertPreconditions = (order: ForwardedOrderRecord) => {
      this.assertExpectedOfferEpoch(order, expectedOfferEpoch);
      this.assertExpectedUpdatedAt(order, expectedUpdatedAt);
    };
    return this.withLock(orderId, async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const canonical = this.isRepositoryReadbackEnabled()
          ? await this.refreshOrderFromRepository(orderId)
          : this.requireOrder(orderId);
        assertPreconditions(canonical);
        const draft = this.cloneOrder(canonical);
        const restoredEpoch = Math.max(
          draft.offerEpoch ?? 0,
          this.orderOfferEpochs.get(draft.mirrorOrderId) ?? 0,
          this.resolveRestoredOfferEpoch(canonical),
          1,
        );
        draft.offerEpoch = restoredEpoch;
        let outcome: { order: ForwardedOrderRecord; persisted: boolean };
        try {
          outcome = await this.markSyncFailed(
            draft,
            command,
            requestId,
            undefined,
            restoredEpoch > 0 ? restoredEpoch : undefined,
            false,
            attempt < 3 ? canonical : undefined,
            undefined,
            assertPreconditions,
          );
        } catch (error) {
          if (
            error instanceof ForwardedOrderWriteConflictError &&
            attempt < 3
          ) {
            continue;
          }
          throw error;
        }
        const { order, persisted } = outcome;
        if (!persisted) {
          // This command's whole job is to durably record the sync-failed
          // state. If that recording itself never landed, reporting success
          // would hide the uncertainty from the caller; surface the same
          // honest degraded-ACK contract persistOrFail uses elsewhere instead.
          throw new ApiRequestError(
            HttpStatus.BAD_GATEWAY,
            "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
            "Forwarded order sync-failure record was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
            {
              orderId,
              context: "report_sync_failure",
            },
            true,
          );
        }
        return this.cloneOrder(order);
      }
      throw new ApiRequestError(
        HttpStatus.BAD_GATEWAY,
        "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        "Forwarded order sync-failure record was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
        {
          orderId,
          context: "report_sync_failure",
        },
        true,
      );
    });
  }

  async engageManualFallback(
    orderId: string,
    command: ForwarderCommandWithOfferEpoch<EngageForwarderManualFallbackCommand>,
    requestId?: string,
  ) {
    const expectedOfferEpoch = this.parseOptionalExpectedOfferEpoch(
      command.expectedOfferEpoch,
    );
    const expectedUpdatedAt = this.parseOptionalExpectedUpdatedAt(
      command.expectedUpdatedAt,
    );
    const assertPreconditions = (order: ForwardedOrderRecord) => {
      this.assertExpectedOfferEpoch(order, expectedOfferEpoch);
      this.assertExpectedUpdatedAt(order, expectedUpdatedAt);
      if (
        order.status === "confirmed_by_platform" ||
        order.status === "completed_synced" ||
        order.status === "lost_race" ||
        order.status === "cancelled_by_platform"
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "FORWARDED_ORDER_ALREADY_RESOLVED",
          "Manual fallback can only be engaged while the forwarded order is still unresolved.",
          {
            orderId,
            status: order.status,
          },
        );
      }
    };
    const buildManualFallbackDraft = (source: ForwardedOrderRecord) => {
      assertPreconditions(source);
      const now = this.nextMonotonicUpdatedAt(source);
      const draft = this.cloneOrder(source);
      const restoredEpoch = Math.max(
        draft.offerEpoch ?? 0,
        this.orderOfferEpochs.get(draft.mirrorOrderId) ?? 0,
        this.resolveRestoredOfferEpoch(source),
      );
      if (restoredEpoch > 0) {
        draft.offerEpoch = restoredEpoch;
      }
      draft.manualFallback = {
        required: true,
        reason: command.reason,
        requestedAt: now,
        requestedBy: command.requestedBy?.trim() || null,
        notes: command.notes?.trim() || null,
      };
      if (
        !draft.reconciliationJob ||
        draft.reconciliationJob.status !== "queued"
      ) {
        if (draft.reconciliationJob) {
          (
            draft as ForwardedOrderRecordWithNativeOrder
          ).reconciliationJobHistory = this.archiveReconciliationJob(
            (draft as ForwardedOrderRecordWithNativeOrder)
              .reconciliationJobHistory,
            draft.reconciliationJob,
          );
        }
        draft.reconciliationJob = this.createReconciliationJob(
          draft,
          "manual_fallback",
          command.reason,
          now,
        );
      }
      draft.updatedAt = now;
      return draft;
    };
    const recordFallbackAudit = (committed: ForwardedOrderRecord) => {
      this.recordAudit(
        {
          actorId: command.requestedBy?.trim() || null,
          actorType: "ops_user",
          tenantId: null,
          moduleName: "forwarder",
          actionName: "engage_manual_fallback",
          resourceType: "forwarded_order",
          resourceId: committed.mirrorOrderId,
          newValuesSummary: {
            status: committed.status,
            manualFallbackRequired: true,
            reconciliationJobId:
              committed.reconciliationJob?.reconciliationJobId ?? null,
          },
        },
        requestId,
      );
      return this.cloneOrder(committed);
    };
    return this.withLock(orderId, async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const canonical = this.isRepositoryReadbackEnabled()
          ? await this.refreshOrderFromRepository(orderId)
          : this.requireOrder(orderId);

        if (typeof this.forwarderRepository?.withTransaction === "function") {
          let txDraft: ForwardedOrderRecord | null = null;
          let txBaseline: ForwardedOrderRecord = canonical;
          let txPersistAttempted = false;
          try {
            const txOutcome = await this.forwarderRepository.withTransaction(
              async (executor) => {
                const { current } = await this.lockNativeOrder(
                  canonical,
                  executor,
                );
                txBaseline = current;
                const draft = buildManualFallbackDraft(current);
                this.clearStaleMirrorWriteAckUncertainty(draft);
                txDraft = draft;
                txPersistAttempted = true;
                await this.forwarderRepository!.persistChanges(
                  {
                    forwardedOrders: [this.cloneOrder(draft)],
                  },
                  executor,
                );
                return draft;
              },
            );
            if (txOutcome.executed) {
              this.commitOrder(txOutcome.value);
              this.hydrateOrderAuditState(txOutcome.value);
              return recordFallbackAudit(txOutcome.value);
            }
          } catch (error) {
            if (error instanceof ApiRequestError) {
              throw error;
            }
            if (
              error instanceof ForwardedOrderWriteConflictError &&
              attempt < 3
            ) {
              if (!txPersistAttempted) {
                continue;
              }
              const progressed = await this.readLatestConflictingOrder(
                orderId,
                canonical,
              );
              if (progressed) {
                continue;
              }
            }
            if (txPersistAttempted && txDraft) {
              const draftForFail = txDraft as ForwardedOrderRecord;
              const detail =
                error instanceof Error ? error.message : String(error);
              this.forwarderRepository.reportPersistenceFailure(
                error,
                "engage_manual_fallback",
              );
              const { persisted } = await this.markSyncFailed(
                draftForFail,
                {
                  errorCode: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
                  errorMessage: `Durable persistence ACK was not received for engage_manual_fallback: ${detail}`,
                  retryable: true,
                  manualFallbackReason:
                    "Local mirror write was not durably confirmed; verify canonical state via readback/reconciliation before retrying.",
                },
                requestId,
                undefined,
                undefined,
                false,
                undefined,
                txBaseline,
                (locked) => {
                  if (locked.updatedAt !== draftForFail.updatedAt) {
                    assertPreconditions(locked);
                  }
                },
              );
              throw new ApiRequestError(
                HttpStatus.BAD_GATEWAY,
                "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
                "Forwarded order mirror write was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
                {
                  orderId: draftForFail.mirrorOrderId,
                  context: "engage_manual_fallback",
                  persisted,
                },
                true,
              );
            }
            throw error;
          }
        }

        const draft = buildManualFallbackDraft(canonical);
        try {
          const committed = await this.persistOrFail(
            draft,
            {},
            "engage_manual_fallback",
            requestId,
            undefined,
            undefined,
            attempt < 3 ? canonical : undefined,
            canonical,
            undefined,
            (locked) => {
              if (locked.updatedAt !== draft.updatedAt) {
                assertPreconditions(locked);
              }
            },
          );
          return recordFallbackAudit(committed);
        } catch (error) {
          if (
            error instanceof ForwardedOrderWriteConflictError &&
            attempt < 3
          ) {
            continue;
          }
          throw error;
        }
      }
      const fallbackCanonical = this.requireOrder(orderId);
      const finalDraft = buildManualFallbackDraft(fallbackCanonical);
      const finalCommitted = await this.persistOrFail(
        finalDraft,
        {},
        "engage_manual_fallback",
        requestId,
        undefined,
        undefined,
        undefined,
        fallbackCanonical,
        undefined,
        (locked) => {
          if (locked.updatedAt !== finalDraft.updatedAt) {
            assertPreconditions(locked);
          }
        },
      );
      return recordFallbackAudit(finalCommitted);
    });
  }

  private nativeOrderDrivers(order: ForwardedOrderRecord) {
    const drivers = new Set<string>();
    if (order.acceptedDriverId) drivers.add(order.acceptedDriverId);
    const confirmedLocalDriverId = (
      order as ForwardedOrderRecordWithNativeOrder
    ).nativeEventOrderState?.confirmedLocalDriverId;
    if (
      typeof confirmedLocalDriverId === "string" &&
      confirmedLocalDriverId.trim().length > 0
    ) {
      drivers.add(confirmedLocalDriverId.trim());
    }
    // A provisional claim can become dispatched while we wait for its
    // driver's lock. Include both claim formats, but never trust a webhook
    // payload on its own to select a driver.
    for (const claim of [
      order.acceptRelayClaim,
      ...Object.values(order.acceptRelayClaims ?? {}),
    ]) {
      if (claim?.driverId) drivers.add(claim.driverId);
    }
    return drivers;
  }

  private async lockNativeOrder(
    canonical: ForwardedOrderRecord,
    executor: Pick<DatabaseService, "query">,
  ) {
    // Match pre-send and ACK lock order. The upsert may only re-enter a
    // driver lock we already own once the mirror is locked.
    const locked = this.nativeOrderDrivers(canonical);
    for (const driverId of [...locked].sort()) {
      await lockDriverAcceptance(executor, driverId);
    }
    const row = await this.forwarderRepository!.findOrderByMirrorId(
      canonical.mirrorOrderId,
      executor,
      true,
    );
    if (!row) return { current: canonical, stored: canonical };
    const current = this.mergePersistedOrderState(
      this.cloneOrder(canonical),
      row,
    );
    for (const driverId of this.nativeOrderDrivers(current)) {
      if (!locked.has(driverId)) {
        // Throw to roll back the transaction (or ambient savepoint), then
        // retry from readback before any draft, audit or health write.
        throw new ForwardedOrderWriteConflictError(
          "Forwarded order driver changed before the mirror was locked",
        );
      }
    }
    // `current` may keep an unacknowledged local fallback; `stored` is the
    // row this write replaces.
    return { current, stored: this.cloneOrder(row) };
  }

  /**
   * Resolves the effective committed native status for an order. On a
   * `sync_failed` order, `lastNativeStatus` must reflect only the last
   * durably acknowledged platform outcome — never an uncommitted attempt that
   * rolled back. Legacy poisoned rows whose `lastNativeStatus` disagrees with
   * `recordedPlatformOutcome` are reconciled back to the committed outcome.
   */
  private resolveEffectiveLastNativeStatus(
    order: ForwardedOrderRecord,
  ): string | null {
    if (order.status === "broadcasted" || order.status === "received") {
      return null;
    }
    if (order.status !== "sync_failed") {
      return order.lastNativeStatus;
    }
    const committedOutcome = this.recordedPlatformOutcome(order);
    if (!committedOutcome) {
      return null;
    }
    const raw = order.lastNativeStatus?.trim() || null;
    if (
      raw &&
      raw in FORWARDER_SYNC_STATUS_MAP &&
      FORWARDER_SYNC_STATUS_MAP[raw as ForwarderSyncStatus] === committedOutcome
    ) {
      return raw;
    }
    const committedEventNative =
      this.readCommittedNativeEventOrderState(order)?.latestCommittedEvent
        ?.nativeStatus ?? null;
    if (
      committedEventNative &&
      committedEventNative in FORWARDER_SYNC_STATUS_MAP &&
      FORWARDER_SYNC_STATUS_MAP[committedEventNative as ForwarderSyncStatus] ===
        committedOutcome
    ) {
      return committedEventNative;
    }
    return committedOutcome === "completed_synced"
      ? "completed"
      : committedOutcome;
  }

  /**
   * The platform result already recorded for this offer round, if any. A sync
   * failure only masks it, so `markSyncFailed` keeps it in the error payload.
   * Failed attempt metadata lives in `lastSyncError.nativeStatus` and
   * `lastSyncError.payload.failedCommandRetryContext`, separate from the
   * effective committed `lastNativeStatus`.
   */
  private recordedPlatformOutcome(
    order: ForwardedOrderRecord | undefined,
  ): ForwardedOrderStatus | null {
    return resolveRecordedForwardedPlatformOutcome(order);
  }

  /**
   * Drivers to push when the stored order `previous` first becomes
   * `nextStatus`. Selected from our own acceptance and sent claims, never from
   * the platform's payload. Nobody is waiting any more once the round already
   * ended, which also makes replays silent.
   */
  private selectTerminalPushDrivers(
    previous: ForwardedOrderRecord,
    nextStatus: ForwardedOrderStatus,
  ): string[] {
    const retryCtx =
      previous.status === "sync_failed"
        ? this.readFailedCommandRetryContext(previous)
        : null;
    const outcome =
      retryCtx?.kind === "lost_commit_ack"
        ? retryCtx.priorOutcomeBeforeCommand
        : this.recordedPlatformOutcome(previous);
    if (
      (nextStatus !== "lost_race" && nextStatus !== "cancelled_by_platform") ||
      outcome === "lost_race" ||
      outcome === "cancelled_by_platform"
    ) {
      return [];
    }
    const accepted = previous.acceptedDriverId;
    const drivers = new Set(
      this.getDispatchedAcceptRelayClaimsForEpoch(
        previous,
        this.resolveRestoredOfferEpoch(previous),
      ).map((claim) => claim.driverId),
    );
    if (outcome === "confirmed_by_platform" || outcome === "completed_synced") {
      // The platform awarded the trip: only the winner still has it to lose,
      // and a lost race concerns only the others. When no local driver was
      // attributed, suppress cancel push only if the platform explicitly named
      // a non-local winner; if confirmation had no known winner, notify all
      // accepting local drivers.
      if (nextStatus === "cancelled_by_platform") {
        if (accepted) {
          return [accepted];
        }
        return this.readPayloadDriverId(previous.authoritativeSnapshot)
          ? []
          : [...drivers];
      }
      if (accepted) {
        drivers.delete(accepted);
      }
    } else if (accepted) {
      drivers.add(accepted);
    }
    return [...drivers];
  }

  private pushTerminalStatus(
    order: ForwardedOrderRecord,
    driverIds: readonly string[],
    requestId?: string,
  ) {
    this.urgentPushDispatcher?.dispatchTerminalStatus(
      this.buildOrderPush(order, driverIds, requestId),
    );
  }

  private buildOrderPush(
    order: ForwardedOrderRecord,
    driverIds: readonly string[],
    requestId?: string,
  ): ForwardedOrderPush {
    return {
      order,
      driverIds,
      requestId,
      toTaskView: (source, driverId) => {
        const record = this.cloneOrder(source);
        return this.isForwardedOrderVisibleToDriver(record, driverId)
          ? this.mapForwardedOrderToView(record, undefined, driverId)
          : null;
      },
    };
  }

  private cloneCommittedEventDescriptor(
    descriptor: ForwardedCommittedEventDescriptor | null | undefined,
  ): ForwardedCommittedEventDescriptor | null {
    return descriptor
      ? {
          ...descriptor,
          ...(descriptor.acceptedPreviousUpdatedAts
            ? {
                acceptedPreviousUpdatedAts: [
                  ...descriptor.acceptedPreviousUpdatedAts,
                ],
              }
            : {}),
          ...(descriptor.acceptedReconciliationJobIds
            ? {
                acceptedReconciliationJobIds: [
                  ...descriptor.acceptedReconciliationJobIds,
                ],
              }
            : {}),
        }
      : null;
  }

  private cloneNativeEventOrderState(
    state: ForwardedNativeEventOrderState | null | undefined,
  ): ForwardedNativeEventOrderState | null {
    return state
      ? {
          ...state,
          seenEventRefs: [...state.seenEventRefs],
          ...(state.seenSyncRequestKeys !== undefined
            ? { seenSyncRequestKeys: [...state.seenSyncRequestKeys] }
            : {}),
          ...(state.preBroadcastEvent !== undefined
            ? {
                preBroadcastEvent: state.preBroadcastEvent
                  ? { ...state.preBroadcastEvent }
                  : null,
              }
            : {}),
          ...(state.latestCommittedEvent !== undefined
            ? {
                latestCommittedEvent: this.cloneCommittedEventDescriptor(
                  state.latestCommittedEvent,
                ),
              }
            : {}),
        }
      : null;
  }

  private archiveReconciliationJob(
    history: readonly ReconciliationJobRecord[] | undefined,
    job: ReconciliationJobRecord | null | undefined,
  ): ReconciliationJobRecord[] | undefined {
    if (!job) {
      return history ? history.map((entry) => ({ ...entry })) : undefined;
    }
    const next = history ? history.map((entry) => ({ ...entry })) : [];
    const index = next.findIndex(
      (entry) => entry.reconciliationJobId === job.reconciliationJobId,
    );
    if (index === -1) {
      next.push({ ...job });
    } else {
      next[index] = { ...job };
    }
    return next;
  }

  private readFailedCommandRetryContext(
    order: ForwardedOrderRecord,
  ): ForwardedFailedCommandRetryContext | null {
    const raw = order.lastSyncError?.payload?.failedCommandRetryContext;
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const obj = raw as Record<string, unknown>;
    if (
      (obj.kind !== "lost_commit_ack" && obj.kind !== "rollback_fallback") ||
      (obj.context !== "sync_forwarded_order_status" &&
        obj.context !== "complete_forwarder_reconciliation") ||
      typeof obj.offerEpoch !== "number" ||
      typeof obj.previousUpdatedAt !== "string" ||
      typeof obj.failedAt !== "string" ||
      typeof obj.nativeStatus !== "string" ||
      !PLATFORM_OUTCOMES.has(obj.outcome) ||
      typeof obj.payloadFingerprint !== "string"
    ) {
      return null;
    }
    const readStringArray = (value: unknown): string[] | undefined => {
      if (!Array.isArray(value)) {
        return undefined;
      }
      const filtered = value.filter(
        (item): item is string =>
          typeof item === "string" && item.trim().length > 0,
      );
      return filtered.length > 0 ? [...new Set(filtered)] : undefined;
    };
    const acceptedPreviousUpdatedAts = readStringArray(
      obj.acceptedPreviousUpdatedAts,
    );
    const acceptedReconciliationJobIds = readStringArray(
      obj.acceptedReconciliationJobIds,
    );
    const acceptedRequestIds = readStringArray(obj.acceptedRequestIds);
    return {
      kind: obj.kind,
      context: obj.context,
      offerEpoch: obj.offerEpoch,
      previousUpdatedAt: obj.previousUpdatedAt,
      ...(acceptedPreviousUpdatedAts ? { acceptedPreviousUpdatedAts } : {}),
      committedDraftUpdatedAt:
        typeof obj.committedDraftUpdatedAt === "string"
          ? obj.committedDraftUpdatedAt
          : null,
      failedAt: obj.failedAt,
      previousReconciliationJobId:
        typeof obj.previousReconciliationJobId === "string"
          ? obj.previousReconciliationJobId
          : null,
      failureReconciliationJobId:
        typeof obj.failureReconciliationJobId === "string"
          ? obj.failureReconciliationJobId
          : null,
      ...(acceptedReconciliationJobIds ? { acceptedReconciliationJobIds } : {}),
      priorOutcomeBeforeCommand: PLATFORM_OUTCOMES.has(
        obj.priorOutcomeBeforeCommand,
      )
        ? (obj.priorOutcomeBeforeCommand as ForwardedOrderStatus)
        : null,
      nativeStatus: obj.nativeStatus,
      outcome: obj.outcome as ForwardedOrderStatus,
      requestId:
        typeof obj.requestId === "string" && obj.requestId.trim()
          ? obj.requestId.trim()
          : null,
      ...(acceptedRequestIds ? { acceptedRequestIds } : {}),
      providerSequence: parseNativeSequence(obj.providerSequence),
      providerOccurredAtKey:
        typeof obj.providerOccurredAtKey === "string" &&
        obj.providerOccurredAtKey.trim()
          ? obj.providerOccurredAtKey
          : null,
      providerEventRef: parseNativeEventRef(obj.providerEventRef),
      payloadFingerprint: obj.payloadFingerprint,
      ...(obj.mismatchCount !== undefined
        ? {
            mismatchCount:
              typeof obj.mismatchCount === "number" ? obj.mismatchCount : null,
          }
        : {}),
      ...(obj.notes !== undefined
        ? { notes: typeof obj.notes === "string" ? obj.notes : null }
        : {}),
    };
  }

  private matchesFailedCommandRetryContext(
    order: ForwardedOrderRecord,
    ctx: ForwardedFailedCommandRetryContext | null,
    params: {
      context:
        | "sync_forwarded_order_status"
        | "complete_forwarder_reconciliation";
      command:
        | SyncForwardedOrderStatusCommand
        | CompleteForwarderReconciliationCommand;
      requestId?: string | undefined;
      expectedOfferEpoch?: number | undefined;
      expectedUpdatedAt?: string | undefined;
      expectedReconciliationJobId?: string | undefined;
      mismatchCount?: number | undefined;
      notes?: string | null | undefined;
    },
  ): boolean {
    if (!ctx || order.status !== "sync_failed") {
      return false;
    }
    if (ctx.context !== params.context) {
      return false;
    }
    if (order.updatedAt !== ctx.failedAt) {
      return false;
    }
    const currentJobId = order.reconciliationJob?.reconciliationJobId ?? null;
    if (currentJobId !== ctx.failureReconciliationJobId) {
      return false;
    }
    if (
      ctx.failureReconciliationJobId !== null &&
      order.reconciliationJob?.status !== "queued"
    ) {
      return false;
    }
    if (ctx.offerEpoch === 0) {
      if (!this.isPreBroadcastEligibleOrder(order)) {
        return false;
      }
      if (
        params.expectedOfferEpoch !== undefined &&
        params.expectedOfferEpoch !== 0 &&
        params.expectedOfferEpoch !== this.resolveCurrentOfferEpoch(order)
      ) {
        return false;
      }
    } else {
      if (this.resolveCurrentOfferEpoch(order) !== ctx.offerEpoch) {
        return false;
      }
      if (
        params.expectedOfferEpoch !== undefined &&
        params.expectedOfferEpoch !== ctx.offerEpoch
      ) {
        return false;
      }
    }
    const acceptedUpdatedAts = new Set<string>([
      ctx.previousUpdatedAt,
      order.updatedAt,
      ...(ctx.acceptedPreviousUpdatedAts ?? []),
      ...(ctx.committedDraftUpdatedAt ? [ctx.committedDraftUpdatedAt] : []),
    ]);
    if (
      params.expectedUpdatedAt !== undefined &&
      !acceptedUpdatedAts.has(params.expectedUpdatedAt)
    ) {
      return false;
    }
    const acceptedJobIds = new Set<string | null>([
      ctx.previousReconciliationJobId,
      ctx.failureReconciliationJobId,
      ...(ctx.acceptedReconciliationJobIds ?? []),
    ]);
    if (
      params.context === "complete_forwarder_reconciliation" &&
      params.expectedReconciliationJobId !== undefined &&
      !acceptedJobIds.has(params.expectedReconciliationJobId)
    ) {
      return false;
    }
    const incoming = params.command.payload ?? {};
    const incomingSeq = parseNativeSequence(incoming.providerSequence);
    const incomingTimeKey = parseNativeTimeKey(incoming.providerOccurredAt);
    const incomingRef = parseNativeEventRef(incoming.providerEventRef);
    const incomingFp = stableSerializePayload(incoming);
    if (
      ctx.nativeStatus !== params.command.nativeStatus ||
      ctx.payloadFingerprint !== incomingFp ||
      ctx.providerSequence !== incomingSeq ||
      ctx.providerOccurredAtKey !== incomingTimeKey ||
      ctx.providerEventRef !== incomingRef
    ) {
      return false;
    }
    if (params.context === "complete_forwarder_reconciliation") {
      if (
        (ctx.mismatchCount ?? null) !== (params.mismatchCount ?? null) ||
        (ctx.notes ?? null) !== (params.notes ?? null)
      ) {
        return false;
      }
    }
    const normalizedReqId = params.requestId?.trim() || null;
    const matchesPriorUpdatedAt =
      params.expectedUpdatedAt !== undefined &&
      (params.expectedUpdatedAt === ctx.previousUpdatedAt ||
        (ctx.acceptedPreviousUpdatedAts?.includes(params.expectedUpdatedAt) ??
          false));
    const hasIdentity =
      (normalizedReqId !== null &&
        (ctx.requestId === normalizedReqId ||
          (ctx.acceptedRequestIds?.includes(normalizedReqId) ?? false))) ||
      ctx.providerSequence !== null ||
      ctx.providerEventRef !== null ||
      ctx.providerOccurredAtKey !== null ||
      matchesPriorUpdatedAt;
    return hasIdentity;
  }

  private matchesCommittedEventReplay(
    order: ForwardedOrderRecord,
    latest: ForwardedCommittedEventDescriptor | null | undefined,
    params: {
      source: "sync" | "reconciliation";
      nextStatus: ForwardedOrderStatus;
      command:
        | SyncForwardedOrderStatusCommand
        | CompleteForwarderReconciliationCommand;
      requestId?: string | undefined;
      expectedOfferEpoch?: number | undefined;
      expectedUpdatedAt?: string | undefined;
      expectedReconciliationJobId?: string | undefined;
      allowPreBroadcastZeroEpoch?: boolean | undefined;
      mismatchCount?: number | undefined;
      notes?: string | null | undefined;
    },
  ): boolean {
    if (!latest || latest.source !== params.source) {
      return false;
    }
    if (
      order.updatedAt !== latest.committedUpdatedAt ||
      order.status !== params.nextStatus ||
      order.reconciliationJob?.status === "queued"
    ) {
      return false;
    }
    if (params.source === "reconciliation") {
      if (
        !order.reconciliationJob ||
        order.reconciliationJob.reconciliationJobId !==
          latest.reconciliationJobId ||
        order.reconciliationJob.status !== "completed"
      ) {
        return false;
      }
      const acceptedJobIds = new Set<string | null>([
        latest.reconciliationJobId,
        ...(latest.acceptedReconciliationJobIds ?? []),
      ]);
      if (
        params.expectedReconciliationJobId !== undefined &&
        !acceptedJobIds.has(params.expectedReconciliationJobId)
      ) {
        return false;
      }
    }
    const currentEpoch = this.resolveCurrentOfferEpoch(order);
    const isPreBroadcastZeroEpochTransition =
      params.allowPreBroadcastZeroEpoch === true &&
      params.expectedOfferEpoch === 0 &&
      latest.previousOfferEpoch === 0 &&
      latest.offerEpoch === 1 &&
      currentEpoch === 1 &&
      this.isPreBroadcastEligibleOrder(order);
    if (
      params.expectedOfferEpoch !== undefined &&
      params.expectedOfferEpoch !== currentEpoch &&
      !isPreBroadcastZeroEpochTransition
    ) {
      return false;
    }
    const acceptedPrevious =
      params.expectedUpdatedAt !== undefined &&
      (params.expectedUpdatedAt === latest.previousUpdatedAt ||
        (latest.acceptedPreviousUpdatedAts?.includes(
          params.expectedUpdatedAt,
        ) ??
          false));
    if (
      params.expectedUpdatedAt !== undefined &&
      params.expectedUpdatedAt !== order.updatedAt &&
      !acceptedPrevious
    ) {
      return false;
    }
    const incoming = params.command.payload ?? {};
    const incomingSeq = parseNativeSequence(incoming.providerSequence);
    const incomingTimeKey = parseNativeTimeKey(incoming.providerOccurredAt);
    const incomingRef = parseNativeEventRef(incoming.providerEventRef);
    const incomingFp = stableSerializePayload(incoming);
    if (
      latest.nativeStatus !== params.command.nativeStatus ||
      latest.payloadFingerprint !== incomingFp ||
      latest.providerSequence !== incomingSeq ||
      latest.providerOccurredAtKey !== incomingTimeKey ||
      latest.providerEventRef !== incomingRef
    ) {
      return false;
    }
    if (params.source === "reconciliation") {
      if (
        (latest.mismatchCount ?? null) !== (params.mismatchCount ?? null) ||
        (latest.notes ?? null) !== (params.notes ?? null)
      ) {
        return false;
      }
    }
    const normalizedReqId = params.requestId?.trim() || null;
    const sameRequestId =
      normalizedReqId !== null && latest.requestId === normalizedReqId;
    return (
      latest.providerSequence !== null ||
      latest.providerEventRef !== null ||
      latest.providerOccurredAtKey !== null ||
      acceptedPrevious ||
      (sameRequestId &&
        (params.expectedUpdatedAt === undefined ||
          params.expectedUpdatedAt === order.updatedAt))
    );
  }

  private cloneCompletedReconciliationRequests(
    entries: readonly ForwardedCompletedReconciliationRequest[] | undefined,
  ): ForwardedCompletedReconciliationRequest[] | undefined {
    return entries ? entries.map((entry) => ({ ...entry })) : undefined;
  }

  private resolveCurrentOfferEpoch(order: ForwardedOrderRecord): number {
    return Math.max(
      order.offerEpoch ?? 0,
      this.orderOfferEpochs.get(order.mirrorOrderId) ?? 0,
      this.resolveRestoredOfferEpoch(order),
    );
  }

  private buildPreBroadcastEventDescriptor(
    command: SyncForwardedOrderStatusCommand,
    requestId?: string,
  ): ForwardedPreBroadcastEventDescriptor {
    const incoming = command.payload ?? {};
    return {
      nativeStatus: command.nativeStatus,
      requestId: requestId?.trim() || null,
      providerSequence: parseNativeSequence(incoming.providerSequence),
      providerOccurredAtKey: parseNativeTimeKey(incoming.providerOccurredAt),
      providerEventRef: parseNativeEventRef(incoming.providerEventRef),
    };
  }

  private readPreBroadcastEventDescriptor(
    raw: unknown,
  ): ForwardedPreBroadcastEventDescriptor | null {
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.nativeStatus !== "string" || !obj.nativeStatus.trim()) {
      return null;
    }
    return {
      nativeStatus: obj.nativeStatus,
      requestId:
        typeof obj.requestId === "string" && obj.requestId.trim()
          ? obj.requestId.trim()
          : null,
      providerSequence: parseNativeSequence(obj.providerSequence),
      providerOccurredAtKey:
        typeof obj.providerOccurredAtKey === "string" &&
        obj.providerOccurredAtKey.trim()
          ? obj.providerOccurredAtKey
          : null,
      providerEventRef: parseNativeEventRef(obj.providerEventRef),
    };
  }

  private matchesPreBroadcastEventDescriptor(
    stored: ForwardedPreBroadcastEventDescriptor,
    command: SyncForwardedOrderStatusCommand,
    requestId?: string,
  ): boolean {
    if (stored.nativeStatus !== command.nativeStatus) {
      return false;
    }
    const incoming = command.payload ?? {};
    const incomingSeq = parseNativeSequence(incoming.providerSequence);
    const incomingTimeKey = parseNativeTimeKey(incoming.providerOccurredAt);
    const incomingRef = parseNativeEventRef(incoming.providerEventRef);
    const normalizedReqId = requestId?.trim() || null;
    if (
      stored.providerSequence !== null &&
      incomingSeq !== null &&
      stored.providerSequence !== incomingSeq
    ) {
      return false;
    }
    if (
      stored.providerOccurredAtKey !== null &&
      incomingTimeKey !== null &&
      stored.providerOccurredAtKey !== incomingTimeKey
    ) {
      return false;
    }
    if (
      stored.providerEventRef !== null &&
      incomingRef !== null &&
      stored.providerEventRef !== incomingRef
    ) {
      return false;
    }
    if (
      normalizedReqId !== null &&
      stored.requestId === normalizedReqId &&
      stored.providerSequence === incomingSeq &&
      stored.providerOccurredAtKey === incomingTimeKey &&
      stored.providerEventRef === incomingRef
    ) {
      return true;
    }
    if (stored.providerSequence !== null && incomingSeq === null) {
      return false;
    }
    if (stored.providerOccurredAtKey !== null && incomingTimeKey === null) {
      return false;
    }
    if (stored.providerEventRef !== null && incomingRef === null) {
      return false;
    }
    return (
      (stored.providerSequence !== null &&
        stored.providerSequence === incomingSeq) ||
      (stored.providerEventRef !== null &&
        stored.providerEventRef === incomingRef) ||
      (stored.providerOccurredAtKey !== null &&
        stored.providerOccurredAtKey === incomingTimeKey)
    );
  }

  private isPreBroadcastEligibleOrder(order: ForwardedOrderRecord): boolean {
    return (
      this.resolveCurrentOfferEpoch(order) === 1 &&
      order.candidateDriverIds.length === 0 &&
      (order.driverActionAudits?.length ?? 0) === 0 &&
      order.acceptedDriverId === null
    );
  }

  private classifyPreBroadcastSyncRetry(
    order: ForwardedOrderRecord,
    command: SyncForwardedOrderStatusCommand,
    requestId?: string,
  ): "none" | "committed_replay" | "failed_retry" {
    if (!this.isPreBroadcastEligibleOrder(order)) {
      return "none";
    }
    if (
      order.status === "sync_failed" &&
      this.recordedPlatformOutcome(order) === null
    ) {
      const pre = this.readPreBroadcastEventDescriptor(
        order.lastSyncError?.payload?.preBroadcastRetryEvent,
      );
      if (
        pre &&
        this.matchesPreBroadcastEventDescriptor(pre, command, requestId)
      ) {
        return "failed_retry";
      }
      return "none";
    }
    const committed = this.readCommittedNativeEventOrderState(order);
    if (
      committed?.offerEpoch === 1 &&
      committed.preBroadcastEvent &&
      this.matchesPreBroadcastEventDescriptor(
        committed.preBroadcastEvent,
        command,
        requestId,
      )
    ) {
      return "committed_replay";
    }
    return "none";
  }

  private readCommittedNativeEventOrderState(
    order: ForwardedOrderRecord | undefined,
  ): ForwardedNativeEventOrderState | null {
    if (!order) return null;
    const currentEpoch = this.resolveRestoredOfferEpoch(order);
    const stored = (order as ForwardedOrderRecordWithNativeOrder)
      .nativeEventOrderState;
    if (stored) {
      return stored.offerEpoch === currentEpoch
        ? this.cloneNativeEventOrderState(stored)
        : null;
    }
    const prior = this.recordedPlatformOutcome(order);
    if (!prior) return null;
    const snapshot = order.authoritativeSnapshot;
    const latestEventRef = parseNativeEventRef(snapshot.providerEventRef);
    const isConfirmation =
      prior === "confirmed_by_platform" || prior === "completed_synced";
    return {
      offerEpoch: currentEpoch,
      outcome: prior,
      maxSequence: parseNativeSequence(snapshot.providerSequence),
      maxOccurredAtKey: parseNativeTimeKey(snapshot.providerOccurredAt),
      latestEventRef,
      seenEventRefs: latestEventRef ? [latestEventRef] : [],
      ...(isConfirmation
        ? {
            confirmationDecision:
              order.acceptedDriverId !== null ? "local" : "non_local",
            confirmedLocalDriverId: order.acceptedDriverId,
          }
        : {}),
    };
  }

  private advanceNativeEventOrderState(
    canonical: ForwardedOrderRecord,
    nextStatus: ForwardedOrderStatus,
    command: SyncForwardedOrderStatusCommand,
    offerEpoch: number,
    preBroadcastEvent?: ForwardedPreBroadcastEventDescriptor | null,
    meta?: {
      source: "sync" | "reconciliation";
      previousOfferEpoch?: number | undefined;
      requestId?: string | undefined;
      previousUpdatedAt: string;
      acceptedPreviousUpdatedAts?: string[] | undefined;
      committedUpdatedAt: string;
      reconciliationJobId?: string | null | undefined;
      acceptedReconciliationJobIds?: string[] | undefined;
      mismatchCount?: number | null | undefined;
      notes?: string | null | undefined;
      resolvedAcceptedDriverId?: string | null | undefined;
    },
  ): ForwardedNativeEventOrderState {
    const prev = this.readCommittedNativeEventOrderState(canonical);
    const sameEpochPrev = prev && prev.offerEpoch === offerEpoch ? prev : null;
    const incoming = command.payload ?? {};
    const incomingSeq = parseNativeSequence(incoming.providerSequence);
    const incomingTimeKey = parseNativeTimeKey(incoming.providerOccurredAt);
    const incomingRef = parseNativeEventRef(incoming.providerEventRef);
    const normalizedReqId = meta?.requestId?.trim() || null;
    const maxSequence =
      incomingSeq !== null && sameEpochPrev?.maxSequence != null
        ? Math.max(sameEpochPrev.maxSequence, incomingSeq)
        : (incomingSeq ?? sameEpochPrev?.maxSequence ?? null);
    const maxOccurredAtKey =
      incomingTimeKey !== null && sameEpochPrev?.maxOccurredAtKey != null
        ? incomingTimeKey > sameEpochPrev.maxOccurredAtKey
          ? incomingTimeKey
          : sameEpochPrev.maxOccurredAtKey
        : (incomingTimeKey ?? sameEpochPrev?.maxOccurredAtKey ?? null);
    const seenEventRefs = [...(sameEpochPrev?.seenEventRefs ?? [])];
    if (incomingRef !== null && !seenEventRefs.includes(incomingRef)) {
      seenEventRefs.push(incomingRef);
    }
    const seenSyncRequestKeys = [...(sameEpochPrev?.seenSyncRequestKeys ?? [])];
    const incomingSyncKey =
      meta?.source === "sync"
        ? buildSyncRequestKey(meta.requestId, command.nativeStatus, incoming)
        : null;
    if (
      incomingSyncKey !== null &&
      !seenSyncRequestKeys.includes(incomingSyncKey)
    ) {
      seenSyncRequestKeys.push(incomingSyncKey);
    }
    const latestSyncRequestKey =
      meta?.source === "sync" ? incomingSyncKey : null;
    const latestCommittedEvent: ForwardedCommittedEventDescriptor | null = meta
      ? {
          source: meta.source,
          offerEpoch,
          ...(meta.previousOfferEpoch !== undefined
            ? { previousOfferEpoch: meta.previousOfferEpoch }
            : {}),
          nativeStatus: command.nativeStatus,
          outcome: nextStatus,
          previousUpdatedAt: meta.previousUpdatedAt,
          ...(meta.acceptedPreviousUpdatedAts?.length
            ? {
                acceptedPreviousUpdatedAts: [
                  ...new Set(meta.acceptedPreviousUpdatedAts),
                ],
              }
            : {}),
          committedUpdatedAt: meta.committedUpdatedAt,
          requestId: normalizedReqId,
          providerSequence: incomingSeq,
          providerOccurredAtKey: incomingTimeKey,
          providerEventRef: incomingRef,
          payloadFingerprint: stableSerializePayload(incoming),
          reconciliationJobId: meta.reconciliationJobId ?? null,
          ...(meta.acceptedReconciliationJobIds?.length
            ? {
                acceptedReconciliationJobIds: [
                  ...new Set(meta.acceptedReconciliationJobIds),
                ],
              }
            : {}),
          ...(meta.source === "reconciliation"
            ? {
                mismatchCount: meta.mismatchCount ?? null,
                notes: meta.notes ?? null,
              }
            : {}),
        }
      : null;
    const isConfirmation =
      nextStatus === "confirmed_by_platform" ||
      nextStatus === "completed_synced";
    const confirmationDecision: "local" | "non_local" | null = isConfirmation
      ? (meta?.resolvedAcceptedDriverId ?? null) !== null
        ? "local"
        : "non_local"
      : (sameEpochPrev?.confirmationDecision ?? null);
    const confirmedLocalDriverId: string | null = isConfirmation
      ? (meta?.resolvedAcceptedDriverId ?? null)
      : (sameEpochPrev?.confirmedLocalDriverId ?? null);
    return {
      offerEpoch,
      outcome: nextStatus,
      maxSequence,
      maxOccurredAtKey,
      latestEventRef: incomingRef,
      seenEventRefs,
      latestSyncRequestKey,
      seenSyncRequestKeys,
      preBroadcastEvent: preBroadcastEvent ? { ...preBroadcastEvent } : null,
      latestCommittedEvent,
      confirmationDecision,
      confirmedLocalDriverId,
    };
  }

  // Compare only the same platform mirror's current offer. Receipt order can
  // be supplied as an integer sequence or a UTC timestamp (up to 9 digits).
  private isRepeatedNativeEvent(
    order: ForwardedOrderRecord,
    next: ForwardedOrderStatus,
    command: SyncForwardedOrderStatusCommand,
    reconciliation = false,
    requestId?: string,
  ): boolean {
    const committed = this.readCommittedNativeEventOrderState(order);
    const prior = committed?.outcome ?? this.recordedPlatformOutcome(order);
    if (!prior) return false;
    const incoming = command.payload ?? {};
    const oldSeq = committed?.maxSequence ?? null;
    const newSeq = parseNativeSequence(incoming.providerSequence);
    const oldTime = committed?.maxOccurredAtKey ?? null;
    const newTime = parseNativeTimeKey(incoming.providerOccurredAt);
    const incomingRef = parseNativeEventRef(incoming.providerEventRef);
    const incomingSyncKey = buildSyncRequestKey(
      requestId,
      command.nativeStatus,
      incoming,
    );
    const seq =
      oldSeq !== null && newSeq !== null ? Math.sign(newSeq - oldSeq) : null;
    const time =
      oldTime !== null && newTime !== null
        ? newTime < oldTime
          ? -1
          : newTime > oldTime
            ? 1
            : 0
        : null;
    const seenEvent =
      incomingRef !== null &&
      (committed?.seenEventRefs.includes(incomingRef) ?? false);
    const sameLatestEvent =
      seenEvent && incomingRef === committed?.latestEventRef;
    const supersededEvent = seenEvent && !sameLatestEvent;
    const seenRequest =
      incomingSyncKey !== null &&
      (committed?.seenSyncRequestKeys?.includes(incomingSyncKey) ?? false);
    const sameLatestRequest =
      seenRequest &&
      incomingSyncKey === (committed?.latestSyncRequestKey ?? null);
    const supersededRequest = seenRequest && !sameLatestRequest;
    // A valid sequence can advance twice within a coarse timestamp.
    const repeat =
      sameLatestEvent ||
      sameLatestRequest ||
      seq === 0 ||
      (seq === null && time === 0);
    const reopensClosedOffer =
      ((prior === "cancelled_by_platform" || prior === "lost_race") &&
        (next === "confirmed_by_platform" || next === "completed_synced")) ||
      (prior === "completed_synced" && next === "confirmed_by_platform");
    const maskedOrQueued =
      order.status !== next || order.reconciliationJob?.status === "queued";
    // Manual reconciliation can resolve an unsequenced correction. A regular
    // late callback must not revive the driver's cancelled or lost offer, or
    // roll back a completed trip to confirmed.
    if (
      seq === -1 ||
      time === -1 ||
      supersededEvent ||
      supersededRequest ||
      (repeat && prior !== next) ||
      (repeat && maskedOrQueued) ||
      (reopensClosedOffer && !reconciliation && seq !== 1 && time !== 1)
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "FORWARDED_ORDER_ALREADY_RESOLVED",
        "Native status does not advance this forwarded offer. Re-read the order before reconciling.",
        { orderId: order.mirrorOrderId, status: prior },
      );
    }
    return repeat && !maskedOrQueued;
  }

  private parseOptionalExpectedOfferEpoch(value: unknown): number | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_OFFER_EPOCH",
        "expectedOfferEpoch must be a non-negative safe integer.",
        { expectedOfferEpoch: value },
      );
    }
    return value;
  }

  private parseOptionalExpectedUpdatedAt(value: unknown): string | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_EXPECTED_UPDATED_AT",
        "expectedUpdatedAt must be a non-empty string.",
        { expectedUpdatedAt: value },
      );
    }
    return value;
  }

  private parseOptionalExpectedReconciliationJobId(
    value: unknown,
  ): string | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_RECONCILIATION_JOB_ID",
        "expectedReconciliationJobId must be a non-empty string.",
        { expectedReconciliationJobId: value },
      );
    }
    return value;
  }

  private assertExpectedUpdatedAt(
    order: ForwardedOrderRecord,
    expectedUpdatedAt?: string,
  ): void {
    if (expectedUpdatedAt === undefined) {
      return;
    }
    if (order.updatedAt !== expectedUpdatedAt) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "FORWARDED_ORDER_REVISION_CONFLICT",
        "Forwarded order state changed before this dispatch action was applied. Re-read the order and try again.",
        {
          orderId: order.mirrorOrderId,
          expectedUpdatedAt,
          currentUpdatedAt: order.updatedAt,
          status: order.status,
        },
      );
    }
  }

  private assertExpectedReconciliationJobId(
    order: ForwardedOrderRecord,
    expectedReconciliationJobId?: string,
  ): void {
    if (expectedReconciliationJobId === undefined) {
      return;
    }
    const currentReconciliationJobId =
      order.reconciliationJob?.reconciliationJobId ?? null;
    if (currentReconciliationJobId !== expectedReconciliationJobId) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "FORWARDED_ORDER_REVISION_CONFLICT",
        "Forwarded order reconciliation job changed before this dispatch action was applied. Re-read the order and try again.",
        {
          orderId: order.mirrorOrderId,
          expectedReconciliationJobId,
          currentReconciliationJobId,
          status: order.status,
        },
      );
    }
  }

  private assertExpectedOfferEpoch(
    order: ForwardedOrderRecord,
    expectedOfferEpoch?: number,
  ): void {
    if (expectedOfferEpoch === undefined) {
      return;
    }
    const currentOfferEpoch = this.resolveCurrentOfferEpoch(order);
    if (expectedOfferEpoch !== currentOfferEpoch) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "FORWARDED_OFFER_SUPERSEDED",
        "Forwarded offer round changed before this dispatch action was applied. Re-read the order and try again.",
        {
          orderId: order.mirrorOrderId,
          expectedOfferEpoch,
          currentOfferEpoch,
          status: order.status,
        },
      );
    }
  }

  private resolveSnapshotOutcomeStatus(
    snapshot: Record<string, unknown>,
  ): ForwardedOrderStatus | null {
    const raw = snapshot.nativeStatus;
    if (typeof raw === "string" && raw in FORWARDER_SYNC_STATUS_MAP) {
      return FORWARDER_SYNC_STATUS_MAP[raw as ForwarderSyncStatus];
    }
    return null;
  }

  private nativeSnapshot(
    order: ForwardedOrderRecord,
    command?: SyncForwardedOrderStatusCommand,
    committedOutcome?: ForwardedOrderStatus | null,
    nextAcceptedDriverId?: string | null,
  ) {
    const snapshot = { ...order.authoritativeSnapshot };
    // Keep routing updates, but never attribute an older result's evidence or
    // ordering metadata to a new offer or a later payload. Also never inherit
    // unconfirmed draft fields stored on a sync_failed mirror when its snapshot
    // nativeStatus does not match the last acknowledged platform outcome.
    const effectiveCommittedOutcome =
      committedOutcome !== undefined
        ? committedOutcome
        : this.recordedPlatformOutcome(order);
    const snapshotStatus = this.resolveSnapshotOutcomeStatus(snapshot);
    const snapshotMatchesCommitted =
      order.status !== "sync_failed" ||
      (snapshotStatus !== null && snapshotStatus === effectiveCommittedOutcome);
    const prevSnapshotDriverId = this.readPayloadDriverId(snapshot);
    const prevConfirmedWinner =
      prevSnapshotDriverId ??
      (effectiveCommittedOutcome === "confirmed_by_platform" ||
      effectiveCommittedOutcome === "completed_synced"
        ? order.acceptedDriverId
        : null);
    const incomingDriverId = this.readPayloadDriverId(command?.payload);
    const nextWinner =
      incomingDriverId ??
      (nextAcceptedDriverId !== undefined &&
      nextAcceptedDriverId !== order.acceptedDriverId
        ? nextAcceptedDriverId
        : (nextAcceptedDriverId ?? prevConfirmedWinner));
    const winnerChanged =
      Boolean(command) &&
      ((prevConfirmedWinner !== null &&
        nextWinner !== null &&
        prevConfirmedWinner !== nextWinner) ||
        ((effectiveCommittedOutcome === "confirmed_by_platform" ||
          effectiveCommittedOutcome === "completed_synced") &&
          prevConfirmedWinner !== nextWinner));
    const changed =
      !command ||
      !snapshotMatchesCommitted ||
      snapshot.nativeStatus !== command.nativeStatus ||
      winnerChanged;
    delete snapshot.providerSequence;
    delete snapshot.providerOccurredAt;
    delete snapshot.providerEventRef;
    if (!command || winnerChanged || incomingDriverId !== null) {
      delete snapshot.acceptedDriverId;
      delete snapshot.driverId;
    }
    if (changed) {
      if (
        snapshot.result === snapshot.nativeStatus ||
        snapshot.result === "confirmed" ||
        (typeof snapshot.result === "string" &&
          (snapshot.result in FORWARDER_SYNC_STATUS_MAP ||
            PLATFORM_OUTCOMES.has(snapshot.result)))
      ) {
        delete snapshot.result;
      }
      delete snapshot.driverEtaMinutes;
      delete snapshot.externalWinner;
      delete snapshot.reason;
      delete snapshot.cancelReason;
      delete snapshot.settlementReference;
      delete snapshot.completedAt;
    }
    delete snapshot.nativeStatus;
    return command
      ? { ...snapshot, ...command.payload, nativeStatus: command.nativeStatus }
      : snapshot;
  }

  async syncNativeStatus(
    orderId: string,
    command: ForwarderCommandWithOfferEpoch<SyncForwardedOrderStatusCommand>,
    requestId?: string,
  ) {
    const expectedOfferEpoch = this.parseOptionalExpectedOfferEpoch(
      command.expectedOfferEpoch,
    );
    const expectedUpdatedAt = this.parseOptionalExpectedUpdatedAt(
      command.expectedUpdatedAt,
    );
    const eventDescriptor = this.buildPreBroadcastEventDescriptor(
      command,
      requestId,
    );
    return this.withLock(orderId, async () => {
      const nextStatus = this.resolveNextStatus(command.nativeStatus);

      const replay = async (order: ForwardedOrderRecord) => {
        // A previous delivery may have committed the mirror but failed while
        // closing a linked task. Retry that idempotent step without re-push.
        await this.closeDriverTasksOnTerminalState(order, requestId);
        return {
          status: order.status,
          authoritativeSnapshot: { ...order.authoritativeSnapshot },
        };
      };
      const failedCommandAttempt: FailedCommandAttemptMeta = {
        context: "sync_forwarded_order_status",
        command,
        requestId,
        nextStatus,
        expectedOfferEpoch,
        expectedUpdatedAt,
      };
      const isOwnPreBroadcastSyncRetry = (canonical: ForwardedOrderRecord) => {
        const retryCtx = this.readFailedCommandRetryContext(canonical);
        return (
          retryCtx?.offerEpoch === 0 &&
          this.matchesFailedCommandRetryContext(canonical, retryCtx, {
            context: "sync_forwarded_order_status",
            command,
            requestId,
            expectedOfferEpoch,
            expectedUpdatedAt,
          })
        );
      };
      const resolvePreBroadcastRetryEvent = (
        canonical: ForwardedOrderRecord,
        retryKind: "none" | "committed_replay" | "failed_retry",
        ownPreBroadcastRetry = false,
      ): ForwardedPreBroadcastEventDescriptor | null =>
        this.resolveCurrentOfferEpoch(canonical) === 0 ||
        retryKind === "failed_retry" ||
        ownPreBroadcastRetry
          ? eventDescriptor
          : null;
      const buildSyncDraft = (canonical: ForwardedOrderRecord) => {
        const retryCtx = this.readFailedCommandRetryContext(canonical);
        const isOwnFailureRetry = this.matchesFailedCommandRetryContext(
          canonical,
          retryCtx,
          {
            context: "sync_forwarded_order_status",
            command,
            requestId,
            expectedOfferEpoch,
            expectedUpdatedAt,
          },
        );
        const committedOrderState =
          this.readCommittedNativeEventOrderState(canonical);
        if (
          !isOwnFailureRetry &&
          this.matchesCommittedEventReplay(
            canonical,
            committedOrderState?.latestCommittedEvent,
            {
              source: "sync",
              nextStatus,
              command,
              requestId,
              expectedOfferEpoch,
              expectedUpdatedAt,
              allowPreBroadcastZeroEpoch: true,
            },
          )
        ) {
          return null;
        }
        const preBroadcastRetry =
          expectedOfferEpoch === 0
            ? this.classifyPreBroadcastSyncRetry(canonical, command, requestId)
            : "none";
        if (!isOwnFailureRetry && preBroadcastRetry === "none") {
          this.assertExpectedOfferEpoch(canonical, expectedOfferEpoch);
        }
        if (
          !isOwnFailureRetry &&
          preBroadcastRetry === "committed_replay" &&
          canonical.status === nextStatus &&
          canonical.reconciliationJob?.status !== "queued"
        ) {
          this.assertExpectedUpdatedAt(canonical, expectedUpdatedAt);
          return null;
        }
        if (!isOwnFailureRetry) {
          if (
            this.isRepeatedNativeEvent(
              canonical,
              nextStatus,
              command,
              false,
              requestId,
            )
          ) {
            this.assertExpectedUpdatedAt(canonical, expectedUpdatedAt);
            return null;
          }
          this.assertExpectedUpdatedAt(canonical, expectedUpdatedAt);
        }
        const draft = this.cloneOrder(canonical);
        const updatedAt = this.nextMonotonicUpdatedAt(canonical);
        const acceptedPreviousUpdatedAts = [
          canonical.updatedAt,
          ...(isOwnFailureRetry && retryCtx
            ? [
                retryCtx.previousUpdatedAt,
                ...(retryCtx.acceptedPreviousUpdatedAts ?? []),
                ...(retryCtx.committedDraftUpdatedAt
                  ? [retryCtx.committedDraftUpdatedAt]
                  : []),
              ]
            : []),
        ];
        const previousOfferEpoch =
          isOwnFailureRetry && retryCtx
            ? retryCtx.offerEpoch
            : this.resolveCurrentOfferEpoch(canonical);
        const restoredEpoch = Math.max(
          draft.offerEpoch ?? 0,
          this.orderOfferEpochs.get(draft.mirrorOrderId) ?? 0,
          this.resolveRestoredOfferEpoch(canonical),
          1,
        );
        draft.offerEpoch = restoredEpoch;
        draft.status = nextStatus;
        let attributedClaim: ForwardedOrderAcceptRelayClaim | null = null;
        let attributedAcceptAuditId: string | null = null;
        if (
          nextStatus === "confirmed_by_platform" ||
          nextStatus === "completed_synced"
        ) {
          const attribution = this.resolveConfirmationAttribution(
            canonical,
            restoredEpoch,
            command.payload,
          );
          draft.acceptedDriverId = attribution.acceptedDriverId;
          attributedClaim = attribution.attributedClaim;
          if (attributedClaim) {
            const acceptAuditId = this.buildForwardedDriverAuditId({
              actionName: "relay_driver_accept",
              resourceId: draft.mirrorOrderId,
              driverId: attributedClaim.driverId,
              offerEpoch: restoredEpoch,
              requestId: attributedClaim.requestId,
            });
            attributedAcceptAuditId = acceptAuditId;
            draft.driverActionAudits = this.upsertPersistedDriverActionAudit(
              draft.driverActionAudits,
              {
                auditId: acceptAuditId,
                requestId: attributedClaim.requestId,
                actionName: "relay_driver_accept",
                driverId: attributedClaim.driverId,
                offerEpoch: restoredEpoch,
                action: "accept",
                actorType: "ops_user",
                tenantId: null,
                createdAt:
                  attributedClaim.dispatchedAt ??
                  this.nextMonotonicUpdatedAt(canonical),
              },
            );
          }
        }
        draft.acceptRelayClaim = null;
        draft.acceptRelayClaims =
          this.retainDispatchedAcceptRelayClaimsForEpoch(
            canonical,
            restoredEpoch,
          );
        draft.lastNativeStatus = command.nativeStatus;
        (draft as ForwardedOrderRecordWithNativeOrder).nativeEventOrderState =
          this.advanceNativeEventOrderState(
            canonical,
            nextStatus,
            command,
            restoredEpoch,
            resolvePreBroadcastRetryEvent(
              canonical,
              preBroadcastRetry,
              isOwnFailureRetry && retryCtx?.offerEpoch === 0,
            ),
            {
              source: "sync",
              previousOfferEpoch,
              requestId,
              previousUpdatedAt: canonical.updatedAt,
              acceptedPreviousUpdatedAts,
              committedUpdatedAt: updatedAt,
              resolvedAcceptedDriverId: draft.acceptedDriverId,
            },
          );
        draft.authoritativeSnapshot = this.nativeSnapshot(
          canonical,
          command,
          this.recordedPlatformOutcome(canonical),
          draft.acceptedDriverId,
        );
        draft.updatedAt = updatedAt;
        if (draft.reconciliationJob?.status === "queued") {
          draft.reconciliationJob = {
            ...draft.reconciliationJob,
            status: "completed",
            mismatchCount: 0,
            notes: "Resolved by native status sync.",
            completedAt: draft.updatedAt,
          };
          draft.lastSyncError = null;
          draft.manualFallback = {
            ...draft.manualFallback,
            required: false,
          };
        }
        const adapterHealth = this.updateAdapterHealth(
          draft.platformCode,
          this.buildHealthyAdapterHealthPatch(draft.platformCode),
        );
        return {
          draft,
          restoredEpoch,
          attributedClaim,
          attributedAcceptAuditId,
          adapterHealth,
        };
      };

      const finalizeCommittedSync = async (
        committed: ForwardedOrderRecord,
        restoredEpoch: number,
        attributedClaim: ForwardedOrderAcceptRelayClaim | null,
        attributedAcceptAuditId: string | null,
        pushDriverIds: readonly string[],
      ) => {
        // First, so a failed owned-task closure below cannot swallow it: the
        // retry would see this status as already recorded.
        this.pushTerminalStatus(committed, pushDriverIds, requestId);
        if (attributedClaim && attributedAcceptAuditId) {
          this.recordAcceptRequestId(
            committed.mirrorOrderId,
            restoredEpoch,
            attributedClaim.driverId,
            attributedClaim.requestId,
          );
          const acceptAuditLog = this.recordAudit(
            {
              actorId: attributedClaim.driverId,
              actorType: "ops_user",
              tenantId: null,
              moduleName: "forwarder",
              actionName: "relay_driver_accept",
              resourceType: "forwarded_order",
              resourceId: committed.mirrorOrderId,
              auditId: attributedAcceptAuditId,
              newValuesSummary: {
                status: committed.status,
                acceptedDriverId: committed.acceptedDriverId,
              },
            },
            attributedClaim.requestId,
          );
          this.recordDriverActionAudit(
            committed.mirrorOrderId,
            restoredEpoch,
            attributedClaim.driverId,
            "accept",
            acceptAuditLog ?? {
              auditId: attributedAcceptAuditId,
              requestId: attributedClaim.requestId,
              actionName: "relay_driver_accept",
              actorType: "ops_user",
              tenantId: null,
              createdAt: attributedClaim.dispatchedAt ?? committed.updatedAt,
            },
          );
        }
        this.recordAudit(
          {
            actorId: null,
            actorType: "system",
            tenantId: null,
            moduleName: "forwarder",
            actionName: "sync_forwarded_order_status",
            resourceType: "forwarded_order",
            resourceId: committed.mirrorOrderId,
            newValuesSummary: {
              status: committed.status,
              nativeStatus: committed.lastNativeStatus,
              acceptedDriverId: committed.acceptedDriverId,
            },
          },
          requestId,
        );

        await this.closeDriverTasksOnTerminalState(committed, requestId);

        return {
          status: committed.status,
          authoritativeSnapshot: { ...committed.authoritativeSnapshot },
        };
      };

      const isPureCommittedSyncReplay = (
        canonical: ForwardedOrderRecord,
      ): boolean => {
        if (
          canonical.status !== nextStatus ||
          canonical.reconciliationJob?.status === "queued" ||
          this.isMirrorWriteAckUncertain(canonical)
        ) {
          return false;
        }
        const retryCtx = this.readFailedCommandRetryContext(canonical);
        if (
          this.matchesFailedCommandRetryContext(canonical, retryCtx, {
            context: "sync_forwarded_order_status",
            command,
            requestId,
            expectedOfferEpoch,
            expectedUpdatedAt,
          })
        ) {
          return false;
        }
        const committedOrderState =
          this.readCommittedNativeEventOrderState(canonical);
        if (
          this.matchesCommittedEventReplay(
            canonical,
            committedOrderState?.latestCommittedEvent,
            {
              source: "sync",
              nextStatus,
              command,
              requestId,
              expectedOfferEpoch,
              expectedUpdatedAt,
              allowPreBroadcastZeroEpoch: true,
            },
          )
        ) {
          return true;
        }
        const preBroadcastRetry =
          expectedOfferEpoch === 0
            ? this.classifyPreBroadcastSyncRetry(canonical, command, requestId)
            : "none";
        if (preBroadcastRetry === "committed_replay") {
          return (
            expectedUpdatedAt === undefined ||
            expectedUpdatedAt === canonical.updatedAt
          );
        }
        if (
          expectedOfferEpoch !== undefined &&
          expectedOfferEpoch !== this.resolveCurrentOfferEpoch(canonical)
        ) {
          return false;
        }
        if (
          expectedUpdatedAt !== undefined &&
          expectedUpdatedAt !== canonical.updatedAt
        ) {
          return false;
        }
        try {
          return this.isRepeatedNativeEvent(
            canonical,
            nextStatus,
            command,
            false,
            requestId,
          );
        } catch {
          return false;
        }
      };

      for (let attempt = 0; attempt < 4; attempt += 1) {
        const canonical = this.isRepositoryReadbackEnabled()
          ? await this.refreshOrderFromRepository(orderId)
          : this.requireOrder(orderId);

        if (
          this.isRepositoryReadbackEnabled() &&
          isPureCommittedSyncReplay(canonical)
        ) {
          this.commitOrder(canonical);
          this.hydrateOrderAuditState(canonical);
          return replay(canonical);
        }

        if (typeof this.forwarderRepository?.withTransaction === "function") {
          let txDraft: ForwardedOrderRecord | null = null;
          let txBaseline: ForwardedOrderRecord = canonical;
          let txStoredBaseline: ForwardedOrderRecord = canonical;
          let txPreBroadcastRetryEvent: ForwardedPreBroadcastEventDescriptor | null =
            null;
          let txPersistAttempted = false;
          try {
            const txOutcome = await this.forwarderRepository.withTransaction(
              async (executor) => {
                const { current, stored } = await this.lockNativeOrder(
                  canonical,
                  executor,
                );
                txBaseline = current;
                txStoredBaseline = stored;
                const preRetryKind =
                  expectedOfferEpoch === 0
                    ? this.classifyPreBroadcastSyncRetry(
                        current,
                        command,
                        requestId,
                      )
                    : "none";
                txPreBroadcastRetryEvent = resolvePreBroadcastRetryEvent(
                  current,
                  preRetryKind,
                  isOwnPreBroadcastSyncRetry(current),
                );
                const built = buildSyncDraft(current);
                if (!built) return { replayed: current };
                this.clearStaleMirrorWriteAckUncertainty(built.draft);
                txDraft = built.draft;
                txPersistAttempted = true;
                await this.forwarderRepository!.persistChanges(
                  {
                    forwardedOrders: [this.cloneOrder(built.draft)],
                    adapterHealth: [{ ...built.adapterHealth }],
                  },
                  executor,
                );
                return {
                  replayed: null,
                  ...built,
                  pushDriverIds: this.selectTerminalPushDrivers(
                    stored,
                    nextStatus,
                  ),
                };
              },
            );
            if (txOutcome.executed) {
              if (txOutcome.value.replayed) {
                this.commitOrder(txOutcome.value.replayed);
                this.hydrateOrderAuditState(txOutcome.value.replayed);
                return replay(txOutcome.value.replayed);
              }
              this.commitOrder(txOutcome.value.draft);
              this.hydrateOrderAuditState(txOutcome.value.draft);
              return finalizeCommittedSync(
                txOutcome.value.draft,
                txOutcome.value.restoredEpoch,
                txOutcome.value.attributedClaim,
                txOutcome.value.attributedAcceptAuditId,
                txOutcome.value.pushDriverIds,
              );
            }
          } catch (error) {
            if (
              error instanceof ForwardedOrderWriteConflictError &&
              attempt < 3
            ) {
              if (!txPersistAttempted) continue;
              const progressed = await this.readLatestConflictingOrder(
                orderId,
                canonical,
              );
              if (progressed) {
                continue;
              }
            }
            if (txPersistAttempted && txDraft) {
              const detail =
                error instanceof Error ? error.message : String(error);
              this.forwarderRepository.reportPersistenceFailure(
                error,
                "sync_forwarded_order_status",
              );
              const { persisted } = await this.markSyncFailed(
                txDraft,
                {
                  errorCode: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
                  errorMessage: `Durable persistence ACK was not received for sync_forwarded_order_status: ${detail}`,
                  retryable: true,
                  manualFallbackReason:
                    "Local mirror write was not durably confirmed; verify canonical state via readback/reconciliation before retrying.",
                },
                requestId,
                undefined,
                undefined,
                false,
                undefined,
                txBaseline,
                undefined,
                txPreBroadcastRetryEvent,
                {
                  ...failedCommandAttempt,
                  durableBaseline: txStoredBaseline,
                },
              );
              throw new ApiRequestError(
                HttpStatus.BAD_GATEWAY,
                "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
                "Forwarded order mirror write was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
                {
                  orderId: (txDraft as ForwardedOrderRecord).mirrorOrderId,
                  context: "sync_forwarded_order_status",
                  persisted,
                },
                true,
              );
            }
            throw error;
          }
        }

        const preRetryKind =
          expectedOfferEpoch === 0
            ? this.classifyPreBroadcastSyncRetry(canonical, command, requestId)
            : "none";
        const preBroadcastRetryEvent = resolvePreBroadcastRetryEvent(
          canonical,
          preRetryKind,
          isOwnPreBroadcastSyncRetry(canonical),
        );
        const built = buildSyncDraft(canonical);
        if (!built) return replay(canonical);
        let committed: ForwardedOrderRecord;
        try {
          committed = await this.persistOrFail(
            built.draft,
            {
              adapterHealth: [{ ...built.adapterHealth }],
            },
            "sync_forwarded_order_status",
            requestId,
            undefined,
            undefined,
            attempt < 3 ? canonical : undefined,
            canonical,
            preBroadcastRetryEvent,
            undefined,
            failedCommandAttempt,
          );
        } catch (error) {
          if (
            error instanceof ForwardedOrderWriteConflictError &&
            attempt < 3
          ) {
            continue;
          }
          throw error;
        }
        return finalizeCommittedSync(
          committed,
          built.restoredEpoch,
          built.attributedClaim,
          built.attributedAcceptAuditId,
          this.selectTerminalPushDrivers(canonical, nextStatus),
        );
      }

      const fallbackCanonical = this.requireOrder(orderId);
      const fallbackPreRetryKind =
        expectedOfferEpoch === 0
          ? this.classifyPreBroadcastSyncRetry(
              fallbackCanonical,
              command,
              requestId,
            )
          : "none";
      const fallbackPreBroadcastRetryEvent = resolvePreBroadcastRetryEvent(
        fallbackCanonical,
        fallbackPreRetryKind,
        isOwnPreBroadcastSyncRetry(fallbackCanonical),
      );
      const finalBuilt = buildSyncDraft(fallbackCanonical);
      if (!finalBuilt) return replay(fallbackCanonical);
      const finalCommitted = await this.persistOrFail(
        finalBuilt.draft,
        { adapterHealth: [{ ...finalBuilt.adapterHealth }] },
        "sync_forwarded_order_status",
        requestId,
        undefined,
        undefined,
        undefined,
        fallbackCanonical,
        fallbackPreBroadcastRetryEvent,
        undefined,
        failedCommandAttempt,
      );
      return finalizeCommittedSync(
        finalCommitted,
        finalBuilt.restoredEpoch,
        finalBuilt.attributedClaim,
        finalBuilt.attributedAcceptAuditId,
        this.selectTerminalPushDrivers(fallbackCanonical, nextStatus),
      );
    });
  }

  async completeReconciliation(
    orderId: string,
    command: ForwarderCommandWithOfferEpoch<CompleteForwarderReconciliationCommand>,
    requestId?: string,
  ) {
    const expectedOfferEpoch = this.parseOptionalExpectedOfferEpoch(
      command.expectedOfferEpoch,
    );
    const expectedUpdatedAt = this.parseOptionalExpectedUpdatedAt(
      command.expectedUpdatedAt,
    );
    const expectedReconciliationJobId =
      this.parseOptionalExpectedReconciliationJobId(
        command.expectedReconciliationJobId,
      );
    const normalizedRequestId = requestId?.trim() || null;
    return this.withLock(orderId, async () => {
      const nextStatus = this.resolveNextStatus(command.nativeStatus);

      const replayReconciliation = async (order: ForwardedOrderRecord) => {
        // Preserve already-committed newer state while allowing an unfinished
        // terminal task closure to retry idempotently.
        await this.closeDriverTasksOnTerminalState(order, requestId);
        return this.cloneOrder(order);
      };

      const failedCommandAttempt: FailedCommandAttemptMeta = {
        context: "complete_forwarder_reconciliation",
        command,
        requestId,
        nextStatus,
        expectedOfferEpoch,
        expectedUpdatedAt,
        expectedReconciliationJobId,
      };
      const normalizedNotes = command.notes?.trim() || null;

      const buildReconciliationDraft = (canonical: ForwardedOrderRecord) => {
        const retryCtx = this.readFailedCommandRetryContext(canonical);
        const isOwnFailureRetry = this.matchesFailedCommandRetryContext(
          canonical,
          retryCtx,
          {
            context: "complete_forwarder_reconciliation",
            command,
            requestId,
            expectedOfferEpoch,
            expectedUpdatedAt,
            expectedReconciliationJobId,
            mismatchCount: command.mismatchCount,
            notes: normalizedNotes,
          },
        );
        const committedOrderState =
          this.readCommittedNativeEventOrderState(canonical);
        if (
          !isOwnFailureRetry &&
          this.matchesCommittedEventReplay(
            canonical,
            committedOrderState?.latestCommittedEvent,
            {
              source: "reconciliation",
              nextStatus,
              command,
              requestId,
              expectedOfferEpoch,
              expectedUpdatedAt,
              expectedReconciliationJobId,
              allowPreBroadcastZeroEpoch: true,
              mismatchCount: command.mismatchCount,
              notes: normalizedNotes,
            },
          )
        ) {
          return null;
        }
        if (!isOwnFailureRetry) {
          this.assertExpectedOfferEpoch(canonical, expectedOfferEpoch);
        }
        if (!canonical.reconciliationJob) {
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "FORWARDER_RECONCILIATION_NOT_FOUND",
            "Reconciliation job was not found for the forwarded order.",
            {
              orderId,
            },
          );
        }
        if (!isOwnFailureRetry) {
          this.assertExpectedReconciliationJobId(
            canonical,
            expectedReconciliationJobId,
          );
        }

        const processedEntries =
          (canonical as ForwardedOrderRecordWithNativeOrder)
            .completedReconciliationRequests ?? [];
        const matchingProcessed = normalizedRequestId
          ? processedEntries.filter(
              (entry) => entry.requestId === normalizedRequestId,
            )
          : [];
        if (matchingProcessed.length > 0 && !isOwnFailureRetry) {
          if (
            matchingProcessed.some(
              (entry) =>
                entry.reconciliationJobId ===
                canonical.reconciliationJob!.reconciliationJobId,
            ) &&
            canonical.reconciliationJob.status === "completed" &&
            canonical.status === nextStatus
          ) {
            if (
              !this.matchesCommittedEventReplay(
                canonical,
                committedOrderState?.latestCommittedEvent,
                {
                  source: "reconciliation",
                  nextStatus,
                  command,
                  requestId,
                  expectedOfferEpoch,
                  expectedUpdatedAt,
                  expectedReconciliationJobId,
                  allowPreBroadcastZeroEpoch: true,
                  mismatchCount: command.mismatchCount,
                  notes: normalizedNotes,
                },
              )
            ) {
              this.assertExpectedUpdatedAt(canonical, expectedUpdatedAt);
            }
            return null;
          }
          throw new ApiRequestError(
            HttpStatus.CONFLICT,
            "FORWARDED_ORDER_ALREADY_RESOLVED",
            "Reconciliation request was already processed for an earlier reconciliation job. Re-read the order before reconciling.",
            {
              orderId,
              requestId: normalizedRequestId,
              processedReconciliationJobId:
                matchingProcessed[0]!.reconciliationJobId,
              currentReconciliationJobId:
                canonical.reconciliationJob.reconciliationJobId,
            },
          );
        }

        if (!isOwnFailureRetry) {
          this.assertExpectedUpdatedAt(canonical, expectedUpdatedAt);
        }

        const isOpenReconciliation =
          canonical.reconciliationJob.status === "queued";
        if (!isOwnFailureRetry) {
          if (
            this.isRepeatedNativeEvent(
              canonical,
              nextStatus,
              command,
              isOpenReconciliation,
              requestId,
            )
          ) {
            return null;
          }
          const incoming = command.payload ?? {};
          const hasEventOrderingSignal =
            parseNativeSequence(incoming.providerSequence) !== null ||
            parseNativeTimeKey(incoming.providerOccurredAt) !== null ||
            parseNativeEventRef(incoming.providerEventRef) !== null;
          if (
            !isOpenReconciliation &&
            canonical.status === nextStatus &&
            !hasEventOrderingSignal
          ) {
            return null;
          }
        }
        const completedAt = this.nextMonotonicUpdatedAt(canonical);
        const acceptedPreviousUpdatedAts = [
          canonical.updatedAt,
          ...(isOwnFailureRetry && retryCtx
            ? [
                retryCtx.previousUpdatedAt,
                ...(retryCtx.acceptedPreviousUpdatedAts ?? []),
                ...(retryCtx.committedDraftUpdatedAt
                  ? [retryCtx.committedDraftUpdatedAt]
                  : []),
              ]
            : []),
        ];
        const acceptedReconciliationJobIds = [
          ...new Set(
            [
              canonical.reconciliationJob.reconciliationJobId,
              ...(isOwnFailureRetry && retryCtx
                ? [
                    retryCtx.previousReconciliationJobId,
                    retryCtx.failureReconciliationJobId,
                    ...(retryCtx.acceptedReconciliationJobIds ?? []),
                  ]
                : []),
            ].filter(
              (jobId): jobId is string =>
                typeof jobId === "string" && jobId.trim().length > 0,
            ),
          ),
        ];
        const previousOfferEpoch =
          isOwnFailureRetry && retryCtx
            ? retryCtx.offerEpoch
            : this.resolveCurrentOfferEpoch(canonical);
        const draft = this.cloneOrder(canonical);
        const restoredEpoch = Math.max(
          draft.offerEpoch ?? 0,
          this.orderOfferEpochs.get(draft.mirrorOrderId) ?? 0,
          this.resolveRestoredOfferEpoch(canonical),
          1,
        );
        draft.offerEpoch = restoredEpoch;
        draft.status = nextStatus;
        let attributedClaim: ForwardedOrderAcceptRelayClaim | null = null;
        let attributedAcceptAuditId: string | null = null;
        if (
          nextStatus === "confirmed_by_platform" ||
          nextStatus === "completed_synced"
        ) {
          const attribution = this.resolveConfirmationAttribution(
            canonical,
            restoredEpoch,
            command.payload,
          );
          draft.acceptedDriverId = attribution.acceptedDriverId;
          attributedClaim = attribution.attributedClaim;
          if (attributedClaim) {
            const acceptAuditId = this.buildForwardedDriverAuditId({
              actionName: "relay_driver_accept",
              resourceId: draft.mirrorOrderId,
              driverId: attributedClaim.driverId,
              offerEpoch: restoredEpoch,
              requestId: attributedClaim.requestId,
            });
            attributedAcceptAuditId = acceptAuditId;
            draft.driverActionAudits = this.upsertPersistedDriverActionAudit(
              draft.driverActionAudits,
              {
                auditId: acceptAuditId,
                requestId: attributedClaim.requestId,
                actionName: "relay_driver_accept",
                driverId: attributedClaim.driverId,
                offerEpoch: restoredEpoch,
                action: "accept",
                actorType: "ops_user",
                tenantId: null,
                createdAt: attributedClaim.dispatchedAt ?? completedAt,
              },
            );
          }
        }
        draft.acceptRelayClaim = null;
        draft.acceptRelayClaims =
          this.retainDispatchedAcceptRelayClaimsForEpoch(
            canonical,
            restoredEpoch,
          );
        draft.lastNativeStatus = command.nativeStatus;
        (draft as ForwardedOrderRecordWithNativeOrder).nativeEventOrderState =
          this.advanceNativeEventOrderState(
            canonical,
            nextStatus,
            command,
            restoredEpoch,
            null,
            {
              source: "reconciliation",
              previousOfferEpoch,
              requestId,
              previousUpdatedAt: canonical.updatedAt,
              acceptedPreviousUpdatedAts,
              committedUpdatedAt: completedAt,
              reconciliationJobId:
                canonical.reconciliationJob.reconciliationJobId,
              acceptedReconciliationJobIds,
              mismatchCount: command.mismatchCount,
              notes: normalizedNotes,
              resolvedAcceptedDriverId: draft.acceptedDriverId,
            },
          );
        if (normalizedRequestId) {
          const existingCompleted =
            (draft as ForwardedOrderRecordWithNativeOrder)
              .completedReconciliationRequests ?? [];
          if (
            !existingCompleted.some(
              (entry) =>
                entry.requestId === normalizedRequestId &&
                entry.reconciliationJobId ===
                  canonical.reconciliationJob!.reconciliationJobId,
            )
          ) {
            (
              draft as ForwardedOrderRecordWithNativeOrder
            ).completedReconciliationRequests = [
              ...existingCompleted,
              {
                requestId: normalizedRequestId,
                reconciliationJobId:
                  canonical.reconciliationJob.reconciliationJobId,
                offerEpoch: restoredEpoch,
              },
            ];
          }
        }
        draft.authoritativeSnapshot = this.nativeSnapshot(
          canonical,
          command,
          this.recordedPlatformOutcome(canonical),
          draft.acceptedDriverId,
        );
        draft.lastSyncError = null;
        draft.manualFallback = {
          ...draft.manualFallback,
          required: false,
          notes: command.notes?.trim() ?? draft.manualFallback.notes,
        };
        draft.reconciliationJob = {
          ...draft.reconciliationJob!,
          status: "completed",
          mismatchCount: command.mismatchCount,
          notes: normalizedNotes,
          completedAt,
        };
        draft.updatedAt = completedAt;
        const adapterHealth = this.updateAdapterHealth(
          draft.platformCode,
          this.buildHealthyAdapterHealthPatch(draft.platformCode),
        );
        return {
          draft,
          restoredEpoch,
          attributedClaim,
          attributedAcceptAuditId,
          adapterHealth,
        };
      };

      const finalizeCommittedReconciliation = async (
        committed: ForwardedOrderRecord,
        restoredEpoch: number,
        attributedClaim: ForwardedOrderAcceptRelayClaim | null,
        attributedAcceptAuditId: string | null,
        pushDriverIds: readonly string[],
      ) => {
        // First, so a failed owned-task closure below cannot swallow it: the
        // retry would see this status as already recorded.
        this.pushTerminalStatus(committed, pushDriverIds, requestId);
        if (attributedClaim && attributedAcceptAuditId) {
          this.recordAcceptRequestId(
            committed.mirrorOrderId,
            restoredEpoch,
            attributedClaim.driverId,
            attributedClaim.requestId,
          );
          const acceptAuditLog = this.recordAudit(
            {
              actorId: attributedClaim.driverId,
              actorType: "ops_user",
              tenantId: null,
              moduleName: "forwarder",
              actionName: "relay_driver_accept",
              resourceType: "forwarded_order",
              resourceId: committed.mirrorOrderId,
              auditId: attributedAcceptAuditId,
              newValuesSummary: {
                status: committed.status,
                acceptedDriverId: committed.acceptedDriverId,
              },
            },
            attributedClaim.requestId,
          );
          this.recordDriverActionAudit(
            committed.mirrorOrderId,
            restoredEpoch,
            attributedClaim.driverId,
            "accept",
            acceptAuditLog ?? {
              auditId: attributedAcceptAuditId,
              requestId: attributedClaim.requestId,
              actionName: "relay_driver_accept",
              actorType: "ops_user",
              tenantId: null,
              createdAt: attributedClaim.dispatchedAt ?? committed.updatedAt,
            },
          );
        }
        this.recordAudit(
          {
            actorId: null,
            actorType: "system",
            tenantId: null,
            moduleName: "forwarder",
            actionName: "complete_forwarder_reconciliation",
            resourceType: "forwarded_order",
            resourceId: committed.mirrorOrderId,
            newValuesSummary: {
              status: committed.status,
              nativeStatus: committed.lastNativeStatus,
              reconciliationJobId:
                committed.reconciliationJob!.reconciliationJobId,
            },
          },
          requestId,
        );

        await this.closeDriverTasksOnTerminalState(committed, requestId);

        return this.cloneOrder(committed);
      };

      const isPureCommittedReconciliationReplay = (
        canonical: ForwardedOrderRecord,
      ): boolean => {
        if (
          canonical.status !== nextStatus ||
          canonical.reconciliationJob?.status !== "completed" ||
          this.isMirrorWriteAckUncertain(canonical)
        ) {
          return false;
        }
        const retryCtx = this.readFailedCommandRetryContext(canonical);
        if (
          this.matchesFailedCommandRetryContext(canonical, retryCtx, {
            context: "complete_forwarder_reconciliation",
            command,
            requestId,
            expectedOfferEpoch,
            expectedUpdatedAt,
            expectedReconciliationJobId,
            mismatchCount: command.mismatchCount,
            notes: normalizedNotes,
          })
        ) {
          return false;
        }
        const committedOrderState =
          this.readCommittedNativeEventOrderState(canonical);
        if (
          this.matchesCommittedEventReplay(
            canonical,
            committedOrderState?.latestCommittedEvent,
            {
              source: "reconciliation",
              nextStatus,
              command,
              requestId,
              expectedOfferEpoch,
              expectedUpdatedAt,
              expectedReconciliationJobId,
              allowPreBroadcastZeroEpoch: true,
              mismatchCount: command.mismatchCount,
              notes: normalizedNotes,
            },
          )
        ) {
          return true;
        }
        if (
          (expectedOfferEpoch !== undefined &&
            expectedOfferEpoch !== this.resolveCurrentOfferEpoch(canonical)) ||
          (expectedReconciliationJobId !== undefined &&
            expectedReconciliationJobId !==
              canonical.reconciliationJob.reconciliationJobId) ||
          (expectedUpdatedAt !== undefined &&
            expectedUpdatedAt !== canonical.updatedAt)
        ) {
          return false;
        }
        const processedEntries =
          (canonical as ForwardedOrderRecordWithNativeOrder)
            .completedReconciliationRequests ?? [];
        const matchingProcessed = normalizedRequestId
          ? processedEntries.filter(
              (entry) => entry.requestId === normalizedRequestId,
            )
          : [];
        if (matchingProcessed.length > 0) {
          return matchingProcessed.some(
            (entry) =>
              entry.reconciliationJobId ===
              canonical.reconciliationJob!.reconciliationJobId,
          );
        }
        try {
          if (
            this.isRepeatedNativeEvent(
              canonical,
              nextStatus,
              command,
              false,
              requestId,
            )
          ) {
            return true;
          }
        } catch {
          return false;
        }
        const incoming = command.payload ?? {};
        const hasEventOrderingSignal =
          parseNativeSequence(incoming.providerSequence) !== null ||
          parseNativeTimeKey(incoming.providerOccurredAt) !== null ||
          parseNativeEventRef(incoming.providerEventRef) !== null;
        return !hasEventOrderingSignal;
      };

      for (let attempt = 0; attempt < 4; attempt += 1) {
        const canonical = this.isRepositoryReadbackEnabled()
          ? await this.refreshOrderFromRepository(orderId)
          : this.requireOrder(orderId);

        if (
          this.isRepositoryReadbackEnabled() &&
          isPureCommittedReconciliationReplay(canonical)
        ) {
          this.commitOrder(canonical);
          this.hydrateOrderAuditState(canonical);
          return replayReconciliation(canonical);
        }

        if (typeof this.forwarderRepository?.withTransaction === "function") {
          let txDraft: ForwardedOrderRecord | null = null;
          let txBaseline: ForwardedOrderRecord = canonical;
          let txStoredBaseline: ForwardedOrderRecord = canonical;
          let txPersistAttempted = false;
          try {
            const txOutcome = await this.forwarderRepository.withTransaction(
              async (executor) => {
                const { current, stored } = await this.lockNativeOrder(
                  canonical,
                  executor,
                );
                txBaseline = current;
                txStoredBaseline = stored;
                const built = buildReconciliationDraft(current);
                if (!built) return { replayed: current };
                this.clearStaleMirrorWriteAckUncertainty(built.draft);
                txDraft = built.draft;
                txPersistAttempted = true;
                await this.forwarderRepository!.persistChanges(
                  {
                    forwardedOrders: [this.cloneOrder(built.draft)],
                    adapterHealth: [{ ...built.adapterHealth }],
                  },
                  executor,
                );
                return {
                  replayed: null,
                  ...built,
                  pushDriverIds: this.selectTerminalPushDrivers(
                    stored,
                    nextStatus,
                  ),
                };
              },
            );
            if (txOutcome.executed) {
              if (txOutcome.value.replayed) {
                this.commitOrder(txOutcome.value.replayed);
                this.hydrateOrderAuditState(txOutcome.value.replayed);
                return replayReconciliation(txOutcome.value.replayed);
              }
              this.commitOrder(txOutcome.value.draft);
              this.hydrateOrderAuditState(txOutcome.value.draft);
              return finalizeCommittedReconciliation(
                txOutcome.value.draft,
                txOutcome.value.restoredEpoch,
                txOutcome.value.attributedClaim,
                txOutcome.value.attributedAcceptAuditId,
                txOutcome.value.pushDriverIds,
              );
            }
          } catch (error) {
            if (
              error instanceof ForwardedOrderWriteConflictError &&
              attempt < 3
            ) {
              if (!txPersistAttempted) continue;
              const progressed = await this.readLatestConflictingOrder(
                orderId,
                canonical,
              );
              if (progressed) {
                continue;
              }
            }
            if (txPersistAttempted && txDraft) {
              const detail =
                error instanceof Error ? error.message : String(error);
              this.forwarderRepository.reportPersistenceFailure(
                error,
                "complete_forwarder_reconciliation",
              );
              const { persisted } = await this.markSyncFailed(
                txDraft,
                {
                  errorCode: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
                  errorMessage: `Durable persistence ACK was not received for complete_forwarder_reconciliation: ${detail}`,
                  retryable: true,
                  manualFallbackReason:
                    "Local mirror write was not durably confirmed; verify canonical state via readback/reconciliation before retrying.",
                },
                requestId,
                undefined,
                undefined,
                false,
                undefined,
                txBaseline,
                undefined,
                undefined,
                {
                  ...failedCommandAttempt,
                  durableBaseline: txStoredBaseline,
                },
              );
              throw new ApiRequestError(
                HttpStatus.BAD_GATEWAY,
                "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
                "Forwarded order mirror write was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
                {
                  orderId: (txDraft as ForwardedOrderRecord).mirrorOrderId,
                  context: "complete_forwarder_reconciliation",
                  persisted,
                },
                true,
              );
            }
            throw error;
          }
        }

        const built = buildReconciliationDraft(canonical);
        if (!built) return replayReconciliation(canonical);
        let committed: ForwardedOrderRecord;
        try {
          committed = await this.persistOrFail(
            built.draft,
            {
              adapterHealth: [{ ...built.adapterHealth }],
            },
            "complete_forwarder_reconciliation",
            requestId,
            undefined,
            undefined,
            attempt < 3 ? canonical : undefined,
            canonical,
            undefined,
            undefined,
            failedCommandAttempt,
          );
        } catch (error) {
          if (
            error instanceof ForwardedOrderWriteConflictError &&
            attempt < 3
          ) {
            continue;
          }
          throw error;
        }
        return finalizeCommittedReconciliation(
          committed,
          built.restoredEpoch,
          built.attributedClaim,
          built.attributedAcceptAuditId,
          this.selectTerminalPushDrivers(canonical, nextStatus),
        );
      }

      const fallbackCanonical = this.requireOrder(orderId);
      const finalBuilt = buildReconciliationDraft(fallbackCanonical);
      if (!finalBuilt) return replayReconciliation(fallbackCanonical);
      const finalCommitted = await this.persistOrFail(
        finalBuilt.draft,
        { adapterHealth: [{ ...finalBuilt.adapterHealth }] },
        "complete_forwarder_reconciliation",
        requestId,
        undefined,
        undefined,
        undefined,
        fallbackCanonical,
        undefined,
        undefined,
        failedCommandAttempt,
      );
      return finalizeCommittedReconciliation(
        finalCommitted,
        finalBuilt.restoredEpoch,
        finalBuilt.attributedClaim,
        finalBuilt.attributedAcceptAuditId,
        this.selectTerminalPushDrivers(fallbackCanonical, nextStatus),
      );
    });
  }

  listSyncErrors() {
    return this.forwardedOrders
      .filter((order) => order.lastSyncError != null)
      .map((order) => this.cloneOrder(order));
  }

  listReconciliationJobs() {
    const jobsById = new Map<string, ReconciliationJobRecord>();
    for (const order of this.forwardedOrders) {
      for (const job of (order as ForwardedOrderRecordWithNativeOrder)
        .reconciliationJobHistory ?? []) {
        jobsById.set(job.reconciliationJobId, { ...job });
      }
      if (order.reconciliationJob) {
        jobsById.set(order.reconciliationJob.reconciliationJobId, {
          ...order.reconciliationJob,
        });
      }
    }
    return [...jobsById.values()].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt),
    );
  }

  /**
   * Return open reconciliation issues with full order and finance context so
   * ops and finance can review sync-failed mirrors and distinguish operational
   * mirror failure from commercial settlement truth.
   */
  listReconciliationIssues() {
    return this.forwardedOrders
      .filter(
        (order) =>
          order.reconciliationJob != null &&
          order.reconciliationJob.status === "queued",
      )
      .map((order) => ({
        reconciliationJob: { ...order.reconciliationJob! },
        mirrorOrderId: order.mirrorOrderId,
        platformCode: order.platformCode,
        externalOrderId: order.externalOrderId,
        status: order.status,
        acceptedDriverId: order.acceptedDriverId,
        lastSyncError: order.lastSyncError ? { ...order.lastSyncError } : null,
        financeContext: { ...order.financeContext },
        manualFallback: { ...order.manualFallback },
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      }))
      .sort((left, right) =>
        right.reconciliationJob.createdAt.localeCompare(
          left.reconciliationJob.createdAt,
        ),
      );
  }

  listAdapterHealth() {
    return this.adapterHealth.map((adapter) =>
      this.cloneAdapterHealth(adapter),
    );
  }

  hasAdapter(platformCode: PlatformCode) {
    return Boolean(this.findAdapter(platformCode));
  }

  private async closeDriverTasksOnTerminalState(
    forwardedOrder: ForwardedOrderRecord,
    requestId?: string,
  ) {
    const isTerminal =
      forwardedOrder.status === "lost_race" ||
      forwardedOrder.status === "cancelled_by_platform";

    if (!isTerminal || !this.ownedMobilityService) {
      return;
    }

    // A failed owned workflow write must be visible to the caller. The mirror
    // status has already committed; a repeated terminal sync can retry the
    // cancellation without duplicating a successful task transition.
    await this.ownedMobilityService.cancelForwarderTasks(
      forwardedOrder.mirrorOrderId,
      forwardedOrder.status,
      requestId,
    );
    this.logger.log(
      `Closed driver tasks for forwarder order ${forwardedOrder.mirrorOrderId} (${forwardedOrder.status})`,
    );
  }

  private resolveNextStatus(nativeStatus: string) {
    if (nativeStatus in FORWARDER_SYNC_STATUS_MAP) {
      return FORWARDER_SYNC_STATUS_MAP[nativeStatus as ForwarderSyncStatus];
    }

    throw new ApiRequestError(
      HttpStatus.BAD_REQUEST,
      "UNSUPPORTED_FORWARDER_NATIVE_STATUS",
      "Forwarder native status is not supported by the local mirror.",
      {
        nativeStatus,
      },
    );
  }

  private resolveServiceBucket(
    payload: Record<string, unknown>,
    authoritativeSnapshot: Record<string, unknown>,
  ) {
    const requestedServiceBucket =
      payload.serviceBucket ?? authoritativeSnapshot.serviceBucket;
    if (
      typeof requestedServiceBucket === "string" &&
      !FORWARDER_ROUTING_SERVICE_BUCKETS.includes(
        requestedServiceBucket as (typeof FORWARDER_ROUTING_SERVICE_BUCKETS)[number],
      )
    ) {
      this.logger.warn(
        `Forwarder received unsupported serviceBucket "${requestedServiceBucket}", defaulting to standard_taxi.`,
      );
    }
    return requestedServiceBucket === "business_dispatch"
      ? "business_dispatch"
      : "standard_taxi";
  }

  private async seedRegisteredAdapters() {
    const seededHealth: AdapterHealthRecord[] = [];

    for (const adapter of this.adapters) {
      const existing = this.adapterHealth.find(
        (record) => record.platformCode === adapter.platformCode,
      );
      const snapshot = await this.safeGetHealthSnapshot(adapter);

      if (existing) {
        if (snapshot) {
          seededHealth.push(
            this.updateAdapterHealth(
              adapter.platformCode,
              this.buildHealthSnapshotPatch(snapshot),
            ),
          );
        }
        continue;
      }

      seededHealth.push(
        this.updateAdapterHealth(adapter.platformCode, {
          ...this.buildAdapterHealthBaseline(adapter.platformCode, adapter),
          ...this.buildHealthSnapshotPatch(snapshot),
        }),
      );
    }

    if (seededHealth.length > 0) {
      try {
        await this.persistChanges(
          {
            adapterHealth: seededHealth,
          },
          "seed_forwarder_adapters",
        );
      } catch {
        // Already logged via reportPersistenceFailure inside persistChanges.
        // Adapter-health seeding is best-effort telemetry at boot, not part
        // of the mirror command lifecycle; it must not block module init.
      }
    }
  }

  private findAdapter(platformCode: PlatformCode) {
    return this.adapters.find(
      (adapter) => adapter.platformCode === platformCode,
    );
  }

  private resolveExternalOrderId(
    payload: Record<string, unknown>,
    requestId?: string,
  ) {
    const candidateKeys = ["externalOrderId", "orderId", "bookingId", "id"];

    for (const key of candidateKeys) {
      const candidate = payload[key];
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate;
      }
    }

    return requestId?.trim()
      ? `grab-webhook-${requestId.trim()}`
      : `grab-webhook-${randomUUID()}`;
  }

  private buildFinanceContext(): ForwardedOrderFinanceContext {
    return { ...DEFAULT_FORWARDED_ORDER_FINANCE_CONTEXT };
  }

  private createReconciliationJob(
    order: ForwardedOrderRecord,
    reason: ReconciliationJobRecord["reason"],
    notes: string | null,
    createdAt = new Date().toISOString(),
  ): ReconciliationJobRecord {
    return {
      reconciliationJobId: `FWD-REC-${randomUUID()}`,
      mirrorOrderId: order.mirrorOrderId,
      platformCode: order.platformCode,
      externalOrderId: order.externalOrderId,
      reason,
      status: "queued",
      mismatchCount: 0,
      notes,
      createdAt,
      completedAt: null,
    };
  }

  /**
   * Mutates `draft` (a clone not yet visible to readers — never the live
   * array entry) into the honest degraded sync_failed state and commits it.
   * This is the terminal best-effort recording path: there is no further
   * fallback to escalate to without inventing a fake ACK, so when
   * persisting this degraded state ALSO fails, the lastSyncError/
   * manualFallback are overwritten to flag that double uncertainty instead
   * of silently keeping the original failure's wording as if it had been
   * durably recorded. Must always be called from within `withLock` for this
   * order so the commit below cannot interleave with another command's.
   * Callers that are themselves a top-level durable-ACK command (not
   * already inside another command's own failure handling, e.g.
   * `reportSyncFailure`) must check the returned `persisted` flag and must
   * not report success when it is false.
   */
  private matchesForwardedOrderSnapshot(
    candidate: ForwardedOrderRecord,
    expected: ForwardedOrderRecord,
  ): boolean {
    const matchesCommittedEvent = (
      left: ForwardedCommittedEventDescriptor | null | undefined,
      right: ForwardedCommittedEventDescriptor | null | undefined,
    ): boolean => {
      if (!left && !right) {
        return true;
      }
      if (!left || !right) {
        return false;
      }
      return (
        left.source === right.source &&
        left.offerEpoch === right.offerEpoch &&
        (left.previousOfferEpoch ?? null) ===
          (right.previousOfferEpoch ?? null) &&
        left.nativeStatus === right.nativeStatus &&
        left.outcome === right.outcome &&
        left.previousUpdatedAt === right.previousUpdatedAt &&
        left.committedUpdatedAt === right.committedUpdatedAt &&
        left.requestId === right.requestId &&
        left.providerSequence === right.providerSequence &&
        left.providerOccurredAtKey === right.providerOccurredAtKey &&
        left.providerEventRef === right.providerEventRef &&
        left.payloadFingerprint === right.payloadFingerprint &&
        left.reconciliationJobId === right.reconciliationJobId &&
        (left.mismatchCount ?? null) === (right.mismatchCount ?? null) &&
        (left.notes ?? null) === (right.notes ?? null)
      );
    };
    const sameStringList = (
      left: readonly string[],
      right: readonly string[],
    ): boolean =>
      left.length === right.length &&
      left.every((value, index) => value === right[index]);
    return (
      this.resolveRestoredOfferEpoch(candidate) ===
        this.resolveRestoredOfferEpoch(expected) &&
      candidate.updatedAt === expected.updatedAt &&
      candidate.status === expected.status &&
      candidate.acceptedDriverId === expected.acceptedDriverId &&
      sameStringList(
        candidate.candidateDriverIds,
        expected.candidateDriverIds,
      ) &&
      this.recordedPlatformOutcome(candidate) ===
        this.recordedPlatformOutcome(expected) &&
      (candidate.reconciliationJob?.reconciliationJobId ?? null) ===
        (expected.reconciliationJob?.reconciliationJobId ?? null) &&
      (candidate.reconciliationJob?.status ?? null) ===
        (expected.reconciliationJob?.status ?? null) &&
      matchesCommittedEvent(
        this.readCommittedNativeEventOrderState(candidate)
          ?.latestCommittedEvent,
        this.readCommittedNativeEventOrderState(expected)?.latestCommittedEvent,
      )
    );
  }

  private async markSyncFailed(
    draft: ForwardedOrderRecord,
    command: ReportForwarderSyncFailureCommand,
    requestId?: string,
    acceptedDriverId?: string,
    offerEpoch?: number,
    preserveManualFallbackQueuedJob = false,
    conflictBaseline?: ForwardedOrderRecord,
    committedBaseline?: ForwardedOrderRecord,
    preconditionCheck?: (locked: ForwardedOrderRecord) => void,
    preBroadcastRetryEvent?: ForwardedPreBroadcastEventDescriptor | null,
    failedCommandAttempt?: FailedCommandAttemptMeta | null,
    shouldSkipLockedRow?: (locked: ForwardedOrderRecord) => boolean,
  ): Promise<{
    order: ForwardedOrderRecord;
    persisted: boolean;
    skipped?: boolean;
  }> {
    const liveBaseline = this.forwardedOrders.find(
      (order) => order.mirrorOrderId === draft.mirrorOrderId,
    );
    const fallbackBase = this.cloneOrder(
      committedBaseline ?? liveBaseline ?? draft,
    );
    const effectiveAuditRequestId = requestId?.trim() || randomUUID();
    const isOwnRollback = (candidate: ForwardedOrderRecord): boolean =>
      Boolean(
        committedBaseline &&
        (this.matchesForwardedOrderSnapshot(candidate, committedBaseline) ||
          (failedCommandAttempt?.durableBaseline &&
            this.matchesForwardedOrderSnapshot(
              candidate,
              failedCommandAttempt.durableBaseline,
            ))),
      );
    const isOwnLostCommit = (candidate: ForwardedOrderRecord): boolean => {
      if (!committedBaseline) {
        return false;
      }
      if (failedCommandAttempt) {
        const draftLatest =
          this.readCommittedNativeEventOrderState(draft)?.latestCommittedEvent;
        return Boolean(
          draftLatest && this.matchesForwardedOrderSnapshot(candidate, draft),
        );
      }
      return this.matchesForwardedOrderSnapshot(candidate, draft);
    };

    const buildSyncFailedDraft = (
      base: ForwardedOrderRecord,
      hasDurableRow: boolean,
    ) => {
      const next = this.cloneOrder(base);
      const failedAt = this.nextMonotonicUpdatedAt(base);
      const recordedPlatformOutcome = this.recordedPlatformOutcome(base);
      (next as ForwardedOrderRecordWithNativeOrder).nativeEventOrderState =
        this.readCommittedNativeEventOrderState(base);
      const payload = { ...(command.payload ?? {}) };
      delete payload.recordedPlatformOutcome;
      delete payload.preBroadcastRetryEvent;
      delete payload.failedCommandRetryContext;
      delete payload.mirrorWriteAckUncertain;
      const baseEpoch = this.resolveCurrentOfferEpoch(base);
      const canAttachPreBroadcastRetry =
        Boolean(preBroadcastRetryEvent) &&
        (baseEpoch === 0 ||
          (baseEpoch === 1 &&
            base.status === "sync_failed" &&
            recordedPlatformOutcome === null &&
            base.candidateDriverIds.length === 0 &&
            (base.driverActionAudits?.length ?? 0) === 0 &&
            base.acceptedDriverId === null));
      const attemptedNativeStatus =
        command.nativeStatus?.trim() ||
        failedCommandAttempt?.command.nativeStatus?.trim() ||
        null;
      const lastSyncError: ForwarderSyncErrorRecord = {
        code: command.errorCode,
        message: command.errorMessage,
        retryable: command.retryable,
        failedAt,
        nativeStatus: attemptedNativeStatus,
        payload: {
          ...payload,
          ...(recordedPlatformOutcome ? { recordedPlatformOutcome } : {}),
          ...(canAttachPreBroadcastRetry && preBroadcastRetryEvent
            ? { preBroadcastRetryEvent: { ...preBroadcastRetryEvent } }
            : {}),
        },
      };

      const effectiveClaimEpoch = Math.max(
        offerEpoch ?? 0,
        next.offerEpoch ?? 0,
        this.resolveRestoredOfferEpoch(next),
      );
      if (hasDurableRow || effectiveClaimEpoch > 0) {
        const persistedEpoch = Math.max(
          next.offerEpoch ?? 0,
          offerEpoch ?? 0,
          this.resolveRestoredOfferEpoch(base),
          hasDurableRow ? 1 : 0,
        );
        if (persistedEpoch > 0) {
          next.offerEpoch = persistedEpoch;
        }
      }
      next.status = "sync_failed";
      next.lastNativeStatus = this.resolveEffectiveLastNativeStatus(base);
      next.acceptedDriverId = acceptedDriverId ?? next.acceptedDriverId;
      next.acceptRelayClaim = null;
      next.acceptRelayClaims = this.retainDispatchedAcceptRelayClaimsForEpoch(
        next,
        effectiveClaimEpoch,
      );
      next.lastSyncError = lastSyncError;
      if (!next.manualFallback.required) {
        next.manualFallback = {
          required: true,
          reason: command.manualFallbackReason?.trim() || command.errorMessage,
          requestedAt: failedAt,
          requestedBy: null,
          notes: null,
        };
      }
      if (
        !(
          preserveManualFallbackQueuedJob &&
          next.reconciliationJob?.status === "queued"
        )
      ) {
        if (next.reconciliationJob) {
          (
            next as ForwardedOrderRecordWithNativeOrder
          ).reconciliationJobHistory = this.archiveReconciliationJob(
            (next as ForwardedOrderRecordWithNativeOrder)
              .reconciliationJobHistory,
            next.reconciliationJob,
          );
        }
        next.reconciliationJob = this.createReconciliationJob(
          next,
          "sync_failed",
          command.errorMessage,
          failedAt,
        );
      }
      const ownLostCommit = isOwnLostCommit(base);
      const ownRollback = isOwnRollback(base);
      if (
        failedCommandAttempt &&
        committedBaseline &&
        (ownLostCommit || ownRollback)
      ) {
        const incoming = failedCommandAttempt.command.payload ?? {};
        const normalizedAttemptRequestId =
          failedCommandAttempt.requestId?.trim() || null;
        const attemptMismatchCount =
          failedCommandAttempt.context === "complete_forwarder_reconciliation"
            ? (
                failedCommandAttempt.command as CompleteForwarderReconciliationCommand
              ).mismatchCount
            : undefined;
        const attemptNotes =
          failedCommandAttempt.context === "complete_forwarder_reconciliation"
            ? (
                failedCommandAttempt.command as CompleteForwarderReconciliationCommand
              ).notes?.trim() || null
            : undefined;
        const prevRetryCtx =
          committedBaseline.status === "sync_failed"
            ? this.readFailedCommandRetryContext(committedBaseline)
            : null;
        const isConsecutiveOwnFailure =
          prevRetryCtx !== null &&
          this.matchesFailedCommandRetryContext(
            committedBaseline,
            prevRetryCtx,
            {
              context: failedCommandAttempt.context,
              command: failedCommandAttempt.command,
              requestId: failedCommandAttempt.requestId,
              expectedOfferEpoch: failedCommandAttempt.expectedOfferEpoch,
              expectedUpdatedAt: failedCommandAttempt.expectedUpdatedAt,
              expectedReconciliationJobId:
                failedCommandAttempt.expectedReconciliationJobId,
              mismatchCount: attemptMismatchCount,
              notes: attemptNotes,
            },
          );
        const dedupeStrings = (
          values: readonly (string | null | undefined)[],
        ): string[] => [
          ...new Set(
            values.filter(
              (item): item is string =>
                typeof item === "string" && item.trim().length > 0,
            ),
          ),
        ];
        const acceptedPreviousUpdatedAts = isConsecutiveOwnFailure
          ? dedupeStrings([
              ...(prevRetryCtx.acceptedPreviousUpdatedAts ?? []),
              prevRetryCtx.previousUpdatedAt,
              committedBaseline.updatedAt,
              prevRetryCtx.committedDraftUpdatedAt,
              ownLostCommit ? draft.updatedAt : null,
            ])
          : dedupeStrings([
              committedBaseline.updatedAt,
              ownLostCommit ? draft.updatedAt : null,
            ]);
        const acceptedReconciliationJobIds = isConsecutiveOwnFailure
          ? dedupeStrings([
              ...(prevRetryCtx.acceptedReconciliationJobIds ?? []),
              prevRetryCtx.previousReconciliationJobId,
              prevRetryCtx.failureReconciliationJobId,
              committedBaseline.reconciliationJob?.reconciliationJobId,
              next.reconciliationJob?.reconciliationJobId,
            ])
          : dedupeStrings([
              committedBaseline.reconciliationJob?.reconciliationJobId,
              next.reconciliationJob?.reconciliationJobId,
            ]);
        const acceptedRequestIds = isConsecutiveOwnFailure
          ? dedupeStrings([
              ...(prevRetryCtx.acceptedRequestIds ?? []),
              prevRetryCtx.requestId,
              normalizedAttemptRequestId,
            ])
          : dedupeStrings([normalizedAttemptRequestId]);
        const retryContext: ForwardedFailedCommandRetryContext = {
          kind:
            ownLostCommit ||
            (isConsecutiveOwnFailure && prevRetryCtx.kind === "lost_commit_ack")
              ? "lost_commit_ack"
              : "rollback_fallback",
          context: failedCommandAttempt.context,
          offerEpoch: isConsecutiveOwnFailure
            ? prevRetryCtx.offerEpoch
            : this.resolveCurrentOfferEpoch(committedBaseline),
          previousUpdatedAt: isConsecutiveOwnFailure
            ? prevRetryCtx.previousUpdatedAt
            : committedBaseline.updatedAt,
          ...(acceptedPreviousUpdatedAts.length > 0
            ? { acceptedPreviousUpdatedAts }
            : {}),
          committedDraftUpdatedAt: ownLostCommit
            ? draft.updatedAt
            : isConsecutiveOwnFailure
              ? prevRetryCtx.committedDraftUpdatedAt
              : null,
          failedAt,
          previousReconciliationJobId: isConsecutiveOwnFailure
            ? prevRetryCtx.previousReconciliationJobId
            : (committedBaseline.reconciliationJob?.reconciliationJobId ??
              null),
          failureReconciliationJobId:
            next.reconciliationJob?.reconciliationJobId ?? null,
          ...(acceptedReconciliationJobIds.length > 0
            ? { acceptedReconciliationJobIds }
            : {}),
          priorOutcomeBeforeCommand: isConsecutiveOwnFailure
            ? prevRetryCtx.priorOutcomeBeforeCommand
            : this.recordedPlatformOutcome(committedBaseline),
          nativeStatus: failedCommandAttempt.command.nativeStatus,
          outcome: failedCommandAttempt.nextStatus,
          requestId: isConsecutiveOwnFailure
            ? prevRetryCtx.requestId
            : normalizedAttemptRequestId,
          ...(acceptedRequestIds.length > 0 ? { acceptedRequestIds } : {}),
          providerSequence: parseNativeSequence(incoming.providerSequence),
          providerOccurredAtKey: parseNativeTimeKey(
            incoming.providerOccurredAt,
          ),
          providerEventRef: parseNativeEventRef(incoming.providerEventRef),
          payloadFingerprint: stableSerializePayload(incoming),
          ...(failedCommandAttempt.context ===
          "complete_forwarder_reconciliation"
            ? {
                mismatchCount: attemptMismatchCount ?? null,
                notes: attemptNotes ?? null,
              }
            : {}),
        };
        lastSyncError.payload = {
          ...lastSyncError.payload,
          failedCommandRetryContext: retryContext,
        };
      }
      next.updatedAt = failedAt;
      const auditId =
        acceptedDriverId && offerEpoch !== undefined
          ? this.buildForwardedDriverAuditId({
              actionName: "mark_forwarder_sync_failed",
              resourceId: next.mirrorOrderId,
              driverId: acceptedDriverId,
              offerEpoch,
              requestId: effectiveAuditRequestId,
            })
          : undefined;
      if (acceptedDriverId && offerEpoch !== undefined && auditId) {
        next.offerEpoch = Math.max(next.offerEpoch ?? 0, offerEpoch);
        const existingBaseAccept = (next.driverActionAudits ?? []).some(
          (entry) =>
            entry.offerEpoch === offerEpoch &&
            entry.driverId === acceptedDriverId &&
            entry.action === "accept",
        );
        const draftAcceptAudit = !existingBaseAccept
          ? (draft.driverActionAudits ?? []).find(
              (entry) =>
                entry.offerEpoch === offerEpoch &&
                entry.driverId === acceptedDriverId &&
                entry.action === "accept",
            )
          : undefined;
        if (draftAcceptAudit) {
          next.driverActionAudits = this.upsertPersistedDriverActionAudit(
            next.driverActionAudits,
            draftAcceptAudit,
          );
        }
        next.driverActionAudits = this.upsertPersistedDriverActionAudit(
          next.driverActionAudits,
          {
            auditId,
            requestId: effectiveAuditRequestId,
            actionName: "mark_forwarder_sync_failed",
            driverId: acceptedDriverId,
            offerEpoch,
            action: "accept",
            actorType: "ops_user",
            tenantId: null,
            createdAt: failedAt,
          },
        );
      }
      const adapterHealth = this.updateAdapterHealth(
        next.platformCode,
        this.buildFailureAdapterHealthPatch(
          next.platformCode,
          command,
          failedAt,
        ),
      );
      return { order: next, adapterHealth, auditId, lastSyncError };
    };

    const markUncertain = (
      built: ReturnType<typeof buildSyncFailedDraft>,
      error: unknown,
    ) => {
      const detail = error instanceof Error ? error.message : String(error);
      const uncertainError: ForwarderSyncErrorRecord = {
        ...built.lastSyncError,
        code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        message: `Durable persistence ACK was not received for mark_forwarder_sync_failed (original ${command.errorCode}: ${command.errorMessage}): ${detail}`,
        // `code` alone cannot distinguish this from a cause that merely
        // *describes itself* as ACK-uncertain (see `persistOrFail`, which
        // always passes that same code as the reason it is falling back to
        // sync_failed) but whose fallback write here actually landed. This
        // marker is set only when *this* write itself failed to durably
        // commit, so `isMirrorWriteAckUncertain` can tell the two apart.
        payload: {
          ...built.lastSyncError.payload,
          mirrorWriteAckUncertain: true,
        },
      };
      built.order.lastSyncError = uncertainError;
      built.order.manualFallback = {
        ...built.order.manualFallback,
        reason:
          "Local mirror write was not durably confirmed; verify canonical state via readback/reconciliation before retrying.",
      };
      built.lastSyncError = uncertainError;
    };

    let finalBuilt: ReturnType<typeof buildSyncFailedDraft> | null = null;
    let persisted = true;
    let txExecuted = false;

    if (
      (preconditionCheck ||
        shouldSkipLockedRow ||
        Boolean(committedBaseline)) &&
      typeof this.forwarderRepository?.withTransaction === "function" &&
      this.isRepositoryPersistenceEnabled()
    ) {
      const lockedDrivers = new Set<string>(this.nativeOrderDrivers(draft));
      if (acceptedDriverId) {
        lockedDrivers.add(acceptedDriverId);
      }
      for (const driverId of this.nativeOrderDrivers(fallbackBase)) {
        lockedDrivers.add(driverId);
      }

      for (let lockAttempt = 0; lockAttempt < 4; lockAttempt += 1) {
        let txPersistAttempted = false;
        let lastLockedBase: ForwardedOrderRecord | null = null;
        let lastLockedRow: ForwardedOrderRecord | null = null;
        let hasDurableRow = false;
        try {
          const txOutcome = await this.forwarderRepository.withTransaction(
            async (executor) => {
              for (const driverId of [...lockedDrivers].sort()) {
                await lockDriverAcceptance(executor, driverId);
              }
              const row = await this.forwarderRepository!.findOrderByMirrorId(
                draft.mirrorOrderId,
                executor,
                true,
              );
              if (row) {
                let missingDriverLock = false;
                for (const driverId of this.nativeOrderDrivers(row)) {
                  if (!lockedDrivers.has(driverId)) {
                    lockedDrivers.add(driverId);
                    missingDriverLock = true;
                  }
                }
                if (missingDriverLock) {
                  throw new ForwardedOrderWriteConflictError(
                    "Forwarded order driver changed before the mirror was locked for mark_forwarder_sync_failed",
                  );
                }
                lastLockedRow = this.cloneOrder(row);
                if (
                  committedBaseline &&
                  !isOwnRollback(row) &&
                  !isOwnLostCommit(row)
                ) {
                  return {
                    skipped: true as const,
                    adopted: this.cloneOrder(row),
                  };
                }
                preconditionCheck?.(row);
                if (shouldSkipLockedRow?.(row)) {
                  return {
                    skipped: true as const,
                    adopted: this.cloneOrder(row),
                  };
                }
              }
              const effectiveBase = row
                ? this.cloneOrder(row)
                : this.cloneOrder(fallbackBase);
              hasDurableRow = Boolean(row);
              lastLockedBase = effectiveBase;
              const built = buildSyncFailedDraft(effectiveBase, hasDurableRow);
              txPersistAttempted = true;
              await this.forwarderRepository!.persistChanges(
                {
                  forwardedOrders: [this.cloneOrder(built.order)],
                  adapterHealth: [{ ...built.adapterHealth }],
                },
                executor,
              );
              return { skipped: false as const, built };
            },
          );
          if (txOutcome.executed) {
            if (txOutcome.value.skipped) {
              this.commitOrder(txOutcome.value.adopted);
              this.hydrateOrderAuditState(txOutcome.value.adopted);
              return {
                order: this.cloneOrder(txOutcome.value.adopted),
                persisted: false,
                skipped: true,
              };
            }
            txExecuted = true;
            finalBuilt = txOutcome.value.built;
            persisted = true;
            break;
          }
          // Repository declined to execute transaction; fall through to non-tx path.
          break;
        } catch (error) {
          if (error instanceof ApiRequestError) {
            if (lastLockedRow) {
              this.commitOrder(this.cloneOrder(lastLockedRow));
              this.hydrateOrderAuditState(lastLockedRow);
            }
            throw error;
          }
          if (error instanceof ForwardedOrderWriteConflictError) {
            if (!txPersistAttempted && lockAttempt < 3) {
              continue;
            }
            if (conflictBaseline) {
              const progressed = await this.readLatestConflictingOrder(
                draft.mirrorOrderId,
                conflictBaseline,
              );
              if (progressed) {
                throw error;
              }
            }
          }
          txExecuted = true;
          persisted = false;
          this.forwarderRepository.reportPersistenceFailure(
            error,
            "mark_forwarder_sync_failed",
          );
          const uncertainBase = lastLockedBase ?? fallbackBase;
          finalBuilt = buildSyncFailedDraft(uncertainBase, hasDurableRow);
          markUncertain(finalBuilt, error);
          break;
        }
      }
    }

    if (!txExecuted) {
      let nonTxBase = fallbackBase;
      let nonTxHasDurableRow = false;
      if (
        this.isRepositoryReadbackEnabled() &&
        typeof this.forwarderRepository?.findOrderByMirrorId === "function"
      ) {
        try {
          const row = await this.forwarderRepository.findOrderByMirrorId(
            draft.mirrorOrderId,
          );
          if (row) {
            nonTxBase = this.cloneOrder(row);
            nonTxHasDurableRow = true;
          }
        } catch {
          // Fall back to the local baseline when readback itself fails.
        }
      }
      if (
        nonTxHasDurableRow &&
        committedBaseline &&
        !isOwnRollback(nonTxBase) &&
        !isOwnLostCommit(nonTxBase)
      ) {
        this.commitOrder(this.cloneOrder(nonTxBase));
        this.hydrateOrderAuditState(nonTxBase);
        return {
          order: this.cloneOrder(nonTxBase),
          persisted: false,
          skipped: true,
        };
      }
      try {
        preconditionCheck?.(nonTxBase);
      } catch (error) {
        if (error instanceof ApiRequestError && nonTxHasDurableRow) {
          this.commitOrder(this.cloneOrder(nonTxBase));
          this.hydrateOrderAuditState(nonTxBase);
        }
        throw error;
      }
      if (nonTxHasDurableRow && shouldSkipLockedRow?.(nonTxBase)) {
        this.commitOrder(this.cloneOrder(nonTxBase));
        this.hydrateOrderAuditState(nonTxBase);
        return {
          order: this.cloneOrder(nonTxBase),
          persisted: false,
          skipped: true,
        };
      }
      finalBuilt = buildSyncFailedDraft(nonTxBase, nonTxHasDurableRow);
      try {
        await this.persistChanges(
          {
            forwardedOrders: [this.cloneOrder(finalBuilt.order)],
            adapterHealth: [{ ...finalBuilt.adapterHealth }],
          },
          "mark_forwarder_sync_failed",
        );
      } catch (error) {
        if (
          conflictBaseline &&
          error instanceof ForwardedOrderWriteConflictError
        ) {
          const progressed = await this.readLatestConflictingOrder(
            draft.mirrorOrderId,
            conflictBaseline,
          );
          if (progressed) {
            throw error;
          }
        }
        persisted = false;
        markUncertain(finalBuilt, error);
      }
    }

    const committedDraft = finalBuilt!.order;
    const auditId = finalBuilt!.auditId;
    const lastSyncError = finalBuilt!.lastSyncError;

    this.commitOrder(committedDraft);

    this.recordAudit(
      {
        actorId: acceptedDriverId ?? null,
        actorType: acceptedDriverId ? "ops_user" : "system",
        tenantId: null,
        moduleName: "forwarder",
        actionName: "mark_forwarder_sync_failed",
        resourceType: "forwarded_order",
        resourceId: committedDraft.mirrorOrderId,
        ...(auditId ? { auditId } : {}),
        newValuesSummary: {
          status: committedDraft.status,
          errorCode: lastSyncError.code,
          retryable: lastSyncError.retryable,
          persisted,
          reconciliationJobId:
            committedDraft.reconciliationJob?.reconciliationJobId ?? null,
        },
      },
      acceptedDriverId && offerEpoch !== undefined
        ? effectiveAuditRequestId
        : requestId,
    );
    if (acceptedDriverId && offerEpoch !== undefined && auditId) {
      // The failure event has its own audit ID. A failed pending write may
      // already have bound this round to relay_driver_accept. Use the same
      // binding as a cold read of the fallback row for the driver's receipt.
      this.hydrateOrderAuditState(committedDraft);
    }

    return { order: committedDraft, persisted };
  }

  private updateAdapterHealth(
    platformCode: PlatformCode,
    patch: Partial<AdapterHealthRecord> = {},
  ) {
    const adapter = this.findAdapter(platformCode);
    const existing = this.adapterHealth.find(
      (adapter) => adapter.platformCode === platformCode,
    );
    const baseline = existing
      ? this.normalizeAdapterHealthRecord(existing)
      : this.buildAdapterHealthBaseline(platformCode, adapter);
    const next: AdapterHealthRecord = {
      ...baseline,
      ...patch,
      platformCode,
      capabilitySummary: this.cloneCapabilitySummary(
        patch.capabilitySummary ?? baseline.capabilitySummary,
      ),
      lastCheckedAt: patch.lastCheckedAt ?? new Date().toISOString(),
    };

    if (!existing) {
      this.adapterHealth = [next, ...this.adapterHealth];
      return this.cloneAdapterHealth(next);
    }

    Object.assign(existing, next);
    return this.cloneAdapterHealth(existing);
  }

  private buildAdapterHealthBaseline(
    platformCode: PlatformCode,
    adapter?: ForwarderAdapterInterface,
  ): AdapterHealthRecord {
    const capabilitySummary = this.cloneCapabilitySummary(
      adapter?.capabilitySummary ??
        this.buildFallbackCapabilitySummary(platformCode),
    );
    const isStub = capabilitySummary.productionStatus === "stub";
    const configurationRequired =
      capabilitySummary.productionStatus === "configuration_required";
    const now = new Date().toISOString();

    return {
      platformCode,
      status: isStub
        ? "healthy"
        : configurationRequired
          ? "degraded"
          : "healthy",
      reason: isStub ? "stub" : configurationRequired ? "credential" : "none",
      capabilitySummary,
      credentialStatus: isStub
        ? "stub"
        : configurationRequired
          ? "not_configured"
          : "unknown",
      authStatus: isStub ? "stub" : "unknown",
      webhookStatus: isStub
        ? "stub"
        : capabilitySummary.supportsInboundWebhook
          ? "not_configured"
          : "not_applicable",
      rateLimitStatus: isStub ? "stub" : "unknown",
      lastCheckedAt: now,
      lastError: null,
      lastWebhookReceivedAt: null,
      lastRateLimitAt: null,
      lastAuthFailureAt: null,
    };
  }

  private buildFallbackCapabilitySummary(platformCode: PlatformCode) {
    const registryEntry = PLATFORM_CODE_REGISTRY[platformCode];
    if (registryEntry?.status === "forwarder_stub") {
      return {
        mode: "stub" as const,
        productionStatus: "stub" as const,
        supportsInboundWebhook: true,
        supportsOutboundActions: true,
        supportedWebhookEvents: [],
        notes: [
          `${registryEntry.displayName} is currently a stub-only forwarder adapter.`,
        ],
      };
    }

    return {
      mode: "api" as const,
      productionStatus: "configuration_required" as const,
      supportsInboundWebhook: false,
      supportsOutboundActions: false,
      supportedWebhookEvents: [],
      notes: [
        registryEntry
          ? `No runtime forwarder adapter is registered for ${registryEntry.displayName}.`
          : "No runtime forwarder adapter is registered for this platform.",
      ],
    };
  }

  private cloneCapabilitySummary(
    capabilitySummary: AdapterHealthRecord["capabilitySummary"],
  ) {
    return {
      ...capabilitySummary,
      supportedWebhookEvents: [...capabilitySummary.supportedWebhookEvents],
      notes: [...capabilitySummary.notes],
    };
  }

  private cloneAdapterHealth(
    adapter: AdapterHealthRecord,
  ): AdapterHealthRecord {
    return {
      ...adapter,
      capabilitySummary: this.cloneCapabilitySummary(adapter.capabilitySummary),
    };
  }

  private normalizeAdapterHealthRecord(record: Partial<AdapterHealthRecord>) {
    const adapter = this.findAdapter(record.platformCode as PlatformCode);
    const baseline = this.buildAdapterHealthBaseline(
      record.platformCode as PlatformCode,
      adapter,
    );

    if (baseline.status !== "healthy") {
      return {
        ...baseline,
        ...record,
        status: baseline.status,
        reason: baseline.reason,
        credentialStatus: baseline.credentialStatus,
        authStatus: baseline.authStatus,
        webhookStatus: baseline.webhookStatus,
        rateLimitStatus: baseline.rateLimitStatus,
        platformCode: record.platformCode ?? baseline.platformCode,
        capabilitySummary: this.cloneCapabilitySummary(
          adapter?.capabilitySummary ??
            record.capabilitySummary ??
            baseline.capabilitySummary,
        ),
        lastWebhookReceivedAt: record.lastWebhookReceivedAt ?? null,
        lastRateLimitAt: record.lastRateLimitAt ?? null,
        lastAuthFailureAt: record.lastAuthFailureAt ?? null,
      };
    }

    return {
      ...baseline,
      ...record,
      platformCode: record.platformCode ?? baseline.platformCode,
      capabilitySummary: this.cloneCapabilitySummary(
        adapter?.capabilitySummary ??
          record.capabilitySummary ??
          baseline.capabilitySummary,
      ),
      lastWebhookReceivedAt: record.lastWebhookReceivedAt ?? null,
      lastRateLimitAt: record.lastRateLimitAt ?? null,
      lastAuthFailureAt: record.lastAuthFailureAt ?? null,
    };
  }

  private async safeGetHealthSnapshot(adapter: ForwarderAdapterInterface) {
    if (!adapter.getHealthSnapshot) {
      return null;
    }

    try {
      return await adapter.getHealthSnapshot();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        status: "degraded",
        reason: "platform",
        credentialStatus: "unknown",
        authStatus: "unknown",
        webhookStatus: adapter.capabilitySummary.supportsInboundWebhook
          ? "unknown"
          : "not_applicable",
        rateLimitStatus: "unknown",
        message: `health snapshot failed: ${detail}`,
      } satisfies ForwarderAdapterHealthSnapshot;
    }
  }

  private buildHealthSnapshotPatch(
    snapshot: ForwarderAdapterHealthSnapshot | null,
  ): Partial<AdapterHealthRecord> {
    if (!snapshot) {
      return {};
    }

    return {
      status: snapshot.status,
      reason: snapshot.reason,
      credentialStatus: snapshot.credentialStatus,
      authStatus: snapshot.authStatus,
      webhookStatus: snapshot.webhookStatus,
      rateLimitStatus: snapshot.rateLimitStatus,
      lastCheckedAt: snapshot.checkedAt ?? new Date().toISOString(),
      lastError: snapshot.message ?? null,
    };
  }

  private buildHealthyAdapterHealthPatch(
    platformCode: PlatformCode,
    patch: Partial<AdapterHealthRecord> = {},
  ): Partial<AdapterHealthRecord> {
    const baseline = this.buildAdapterHealthBaseline(
      platformCode,
      this.findAdapter(platformCode),
    );

    const existing = this.adapterHealth.find(
      (record) => record.platformCode === platformCode,
    );

    if (baseline.status !== "healthy") {
      return {
        status: baseline.status,
        reason: baseline.reason,
        credentialStatus: baseline.credentialStatus,
        authStatus: baseline.authStatus,
        webhookStatus: baseline.webhookStatus,
        rateLimitStatus: baseline.rateLimitStatus,
        lastCheckedAt: new Date().toISOString(),
        lastError: existing?.lastError ?? null,
        ...patch,
      };
    }

    return {
      status: "healthy",
      reason: baseline.reason,
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
      ...patch,
    };
  }

  private buildFailureAdapterHealthPatch(
    platformCode: PlatformCode,
    command: ReportForwarderSyncFailureCommand,
    failedAt: string,
  ): Partial<AdapterHealthRecord> {
    const baseline = this.buildAdapterHealthBaseline(
      platformCode,
      this.findAdapter(platformCode),
    );
    const signals =
      `${command.errorCode} ${command.errorMessage} ${command.nativeStatus ?? ""}`.toLowerCase();

    if (baseline.status !== "healthy") {
      return {
        status: baseline.status,
        reason: baseline.reason,
        credentialStatus: baseline.credentialStatus,
        authStatus: baseline.authStatus,
        webhookStatus: baseline.webhookStatus,
        rateLimitStatus: baseline.rateLimitStatus,
        lastCheckedAt: failedAt,
        lastError: `${command.errorCode}: ${command.errorMessage}`,
      };
    }

    const patch: Partial<AdapterHealthRecord> = {
      status: command.retryable ? "degraded" : "down",
      reason: "platform",
      credentialStatus: baseline.credentialStatus,
      authStatus: baseline.authStatus,
      webhookStatus: baseline.webhookStatus,
      rateLimitStatus: baseline.rateLimitStatus,
      lastCheckedAt: failedAt,
      lastError: `${command.errorCode}: ${command.errorMessage}`,
    };

    if (signals.includes("429") || signals.includes("rate limit")) {
      patch.reason = "rate_limit";
      if (baseline.rateLimitStatus !== "stub") {
        patch.rateLimitStatus = "limited";
        patch.lastRateLimitAt = failedAt;
      }
      return patch;
    }

    if (signals.includes("webhook") || signals.includes("signature")) {
      patch.reason = "webhook";
      if (baseline.webhookStatus !== "stub") {
        patch.webhookStatus = "failing";
      }
      return patch;
    }

    if (signals.includes("credential") || signals.includes("secret")) {
      patch.reason = "credential";
      if (baseline.credentialStatus !== "stub") {
        patch.credentialStatus = signals.includes("expired")
          ? "expired"
          : "invalid";
      }
      if (baseline.authStatus !== "stub") {
        patch.authStatus = "invalid";
        patch.lastAuthFailureAt = failedAt;
      }
      return patch;
    }

    if (
      signals.includes("reauth") ||
      signals.includes("token expired") ||
      signals.includes("unauthor") ||
      signals.includes("forbidden") ||
      signals.includes("401") ||
      signals.includes("403")
    ) {
      patch.reason = "auth";
      if (baseline.authStatus !== "stub") {
        patch.authStatus =
          signals.includes("reauth") || signals.includes("expired")
            ? "reauth_required"
            : "invalid";
        patch.lastAuthFailureAt = failedAt;
      }
      if (signals.includes("expired") && baseline.credentialStatus !== "stub") {
        patch.credentialStatus = "expired";
      }
    }

    return patch;
  }

  private async verifyIncomingWebhook(
    adapter: ForwarderAdapterInterface,
    payload: Record<string, unknown>,
    headers: Record<string, string | string[] | undefined>,
  ) {
    const verifiedAt = new Date().toISOString();

    if (!adapter.verifyWebhook) {
      const adapterHealth = this.updateAdapterHealth(
        adapter.platformCode,
        this.buildHealthyAdapterHealthPatch(adapter.platformCode, {
          webhookStatus: adapter.capabilitySummary.supportsInboundWebhook
            ? "healthy"
            : "not_applicable",
          lastWebhookReceivedAt: verifiedAt,
        }),
      );
      this.persistChanges(
        {
          adapterHealth: [adapterHealth],
        },
        "verify_forwarder_webhook",
      ).catch(() => {
        // Already logged via reportPersistenceFailure inside persistChanges.
        // Adapter-health telemetry is best-effort and must not block or
        // reshape the webhook verification outcome itself.
      });
      return;
    }

    try {
      const verification = await adapter.verifyWebhook({
        headers,
        payload,
      });
      if (!verification.accepted) {
        const baseline = this.buildAdapterHealthBaseline(
          adapter.platformCode,
          adapter,
        );
        const adapterHealth = this.updateAdapterHealth(adapter.platformCode, {
          status: baseline.status !== "healthy" ? baseline.status : "degraded",
          reason: baseline.status !== "healthy" ? baseline.reason : "webhook",
          credentialStatus:
            verification.credentialStatus ?? baseline.credentialStatus,
          authStatus: verification.authStatus ?? baseline.authStatus,
          webhookStatus:
            verification.webhookStatus ??
            (baseline.status !== "healthy"
              ? baseline.webhookStatus
              : "failing"),
          lastCheckedAt: verifiedAt,
          lastError:
            verification.detail ?? "Webhook signature verification failed.",
        });
        this.persistChanges(
          {
            adapterHealth: [adapterHealth],
          },
          "verify_forwarder_webhook",
        ).catch(() => {
          // Already logged via reportPersistenceFailure inside
          // persistChanges; this health telemetry write must not block or
          // reshape the (already decided) webhook rejection below.
        });
        throw new ApiRequestError(
          HttpStatus.UNAUTHORIZED,
          "FORWARDER_WEBHOOK_VERIFICATION_FAILED",
          "Forwarder webhook verification failed.",
          {
            platformCode: adapter.platformCode,
          },
        );
      }

      const verifiedHealthPatch: Partial<AdapterHealthRecord> = {
        webhookStatus: verification.webhookStatus ?? "healthy",
        lastWebhookReceivedAt: verifiedAt,
      };
      if (verification.credentialStatus) {
        verifiedHealthPatch.credentialStatus = verification.credentialStatus;
      }
      if (verification.authStatus) {
        verifiedHealthPatch.authStatus = verification.authStatus;
      }

      const adapterHealth = this.updateAdapterHealth(
        adapter.platformCode,
        this.buildHealthyAdapterHealthPatch(
          adapter.platformCode,
          verifiedHealthPatch,
        ),
      );
      this.persistChanges(
        {
          adapterHealth: [adapterHealth],
        },
        "verify_forwarder_webhook",
      ).catch(() => {
        // Already logged via reportPersistenceFailure inside persistChanges.
        // Adapter-health telemetry is best-effort and must not block or
        // reshape the already-accepted webhook verification outcome.
      });
    } catch (error) {
      if (error instanceof ApiRequestError) {
        throw error;
      }

      const detail = error instanceof Error ? error.message : String(error);
      const adapterHealth = this.updateAdapterHealth(adapter.platformCode, {
        status: "degraded",
        reason: "webhook",
        webhookStatus: "failing",
        lastCheckedAt: verifiedAt,
        lastError: detail,
      });
      this.persistChanges(
        {
          adapterHealth: [adapterHealth],
        },
        "verify_forwarder_webhook",
      ).catch(() => {
        // Already logged via reportPersistenceFailure inside persistChanges;
        // this health telemetry write must not mask the real verification
        // error being thrown below.
      });
      throw new ApiRequestError(
        HttpStatus.UNAUTHORIZED,
        "FORWARDER_WEBHOOK_VERIFICATION_FAILED",
        "Forwarder webhook verification failed.",
        {
          platformCode: adapter.platformCode,
        },
      );
    }
  }

  private requireOrder(orderId: string) {
    const forwardedOrder = this.forwardedOrders.find(
      (candidateOrder) => candidateOrder.mirrorOrderId === orderId,
    );
    if (!forwardedOrder) {
      throw new ApiRequestError(
        HttpStatus.NOT_FOUND,
        "FORWARDED_ORDER_NOT_FOUND",
        "Forwarded order was not found.",
        {
          orderId,
        },
      );
    }
    return forwardedOrder;
  }

  private cloneOrder(order: ForwardedOrderRecord) {
    const normalized = this.normalizeOrder(order);

    return {
      ...normalized,
      candidateDriverIds: [...normalized.candidateDriverIds],
      payload: { ...normalized.payload },
      authoritativeSnapshot: { ...normalized.authoritativeSnapshot },
      financeContext: { ...normalized.financeContext },
      lastSyncError: normalized.lastSyncError
        ? {
            ...normalized.lastSyncError,
            payload: { ...normalized.lastSyncError.payload },
          }
        : null,
      manualFallback: { ...normalized.manualFallback },
      reconciliationJob: normalized.reconciliationJob
        ? { ...normalized.reconciliationJob }
        : null,
      ...(normalized.acceptRelayClaim !== undefined
        ? {
            acceptRelayClaim: normalized.acceptRelayClaim
              ? { ...normalized.acceptRelayClaim }
              : null,
          }
        : {}),
      ...(normalized.acceptRelayClaims !== undefined
        ? {
            acceptRelayClaims: normalized.acceptRelayClaims
              ? Object.fromEntries(
                  Object.entries(normalized.acceptRelayClaims).map(
                    ([driverId, claim]) => [driverId, { ...claim }],
                  ),
                )
              : null,
          }
        : {}),
      ...(normalized.driverActionAudits !== undefined
        ? {
            driverActionAudits: normalized.driverActionAudits.map((entry) => ({
              ...entry,
            })),
          }
        : {}),
      ...((normalized as ForwardedOrderRecordWithNativeOrder)
        .nativeEventOrderState !== undefined
        ? {
            nativeEventOrderState: this.cloneNativeEventOrderState(
              (normalized as ForwardedOrderRecordWithNativeOrder)
                .nativeEventOrderState,
            ),
          }
        : {}),
      ...((normalized as ForwardedOrderRecordWithNativeOrder)
        .completedReconciliationRequests !== undefined
        ? {
            completedReconciliationRequests:
              this.cloneCompletedReconciliationRequests(
                (normalized as ForwardedOrderRecordWithNativeOrder)
                  .completedReconciliationRequests,
              ),
          }
        : {}),
      ...((normalized as ForwardedOrderRecordWithNativeOrder)
        .reconciliationJobHistory !== undefined
        ? {
            reconciliationJobHistory: (
              normalized as ForwardedOrderRecordWithNativeOrder
            ).reconciliationJobHistory?.map((entry) => ({ ...entry })),
          }
        : {}),
    };
  }

  private normalizeOrder(order: ForwardedOrderRecord): ForwardedOrderRecord {
    return {
      ...order,
      ...(order.status === "sync_failed"
        ? { lastNativeStatus: this.resolveEffectiveLastNativeStatus(order) }
        : {}),
      orderDomain: "forwarded",
      dispatchSemantics: "forwarder_broadcast",
      financeContext: {
        ...DEFAULT_FORWARDED_ORDER_FINANCE_CONTEXT,
        ...(order.financeContext ?? {}),
      },
      lastSyncError: order.lastSyncError
        ? {
            ...order.lastSyncError,
            payload: { ...order.lastSyncError.payload },
          }
        : null,
      manualFallback: {
        required: order.manualFallback?.required ?? false,
        reason: order.manualFallback?.reason ?? null,
        requestedAt: order.manualFallback?.requestedAt ?? null,
        requestedBy: order.manualFallback?.requestedBy ?? null,
        notes: order.manualFallback?.notes ?? null,
      },
      reconciliationJob: order.reconciliationJob
        ? { ...order.reconciliationJob }
        : null,
      ...(order.driverActionAudits !== undefined
        ? {
            driverActionAudits: order.driverActionAudits.map((entry) => ({
              ...entry,
            })),
          }
        : {}),
      ...((order as ForwardedOrderRecordWithNativeOrder)
        .nativeEventOrderState !== undefined
        ? {
            nativeEventOrderState: this.cloneNativeEventOrderState(
              (order as ForwardedOrderRecordWithNativeOrder)
                .nativeEventOrderState,
            ),
          }
        : {}),
      ...((order as ForwardedOrderRecordWithNativeOrder)
        .completedReconciliationRequests !== undefined
        ? {
            completedReconciliationRequests:
              this.cloneCompletedReconciliationRequests(
                (order as ForwardedOrderRecordWithNativeOrder)
                  .completedReconciliationRequests,
              ),
          }
        : {}),
      ...((order as ForwardedOrderRecordWithNativeOrder)
        .reconciliationJobHistory !== undefined
        ? {
            reconciliationJobHistory: (
              order as ForwardedOrderRecordWithNativeOrder
            ).reconciliationJobHistory?.map((entry) => ({ ...entry })),
          }
        : {}),
    };
  }

  private compareDriverTaskViews(
    left: UnifiedDriverTaskView,
    right: UnifiedDriverTaskView,
  ) {
    const priorityDiff =
      DRIVER_TASK_VIEW_PRIORITY[left.driverActionState] -
      DRIVER_TASK_VIEW_PRIORITY[right.driverActionState];
    if (priorityDiff !== 0) {
      return priorityDiff;
    }

    return right.updatedAt.localeCompare(left.updatedAt);
  }

  private mapOwnedTaskToView(
    task: DriverTaskRecord,
    order: OwnedOrderRecord | null,
  ): UnifiedDriverTaskView {
    const blockingReason = this.resolveOwnedBlockingReason(task);
    const serviceSelection = order?.serviceSelection ?? task.serviceSelection;
    const mirrorPlatform = task.sourcePlatform?.trim() || null;
    const isForwardedMirror = Boolean(
      mirrorPlatform && mirrorPlatform !== "drts",
    );

    if (isForwardedMirror && mirrorPlatform) {
      const linkedOrder =
        this.forwardedOrders.find(
          (item) => item.mirrorOrderId === task.orderId,
        ) ?? null;
      const mirrorDriverActionState: UnifiedDriverTaskView["driverActionState"] =
        task.status === "completed"
          ? "completed"
          : task.status === "proof_pending" ||
              linkedOrder?.manualFallback.required
            ? "blocked"
            : "read_only";
      return {
        ...(serviceSelection
          ? { serviceSelection: { ...serviceSelection } }
          : {}),
        taskId: task.taskId,
        orderId: task.orderId,
        orderDomain: "forwarded",
        sourcePlatform: mirrorPlatform as PlatformCode,
        platformDisplayName: this.resolvePlatformDisplayName(
          mirrorPlatform as PlatformCode,
        ),
        externalOrderId: linkedOrder?.externalOrderId ?? null,
        nativeStatus:
          !linkedOrder || linkedOrder.status === "broadcasted"
            ? null
            : linkedOrder.status === "sync_failed"
              ? "sync_failed"
              : this.resolveEffectiveLastNativeStatus(linkedOrder),
        localStatus: task.status,
        driverActionState: mirrorDriverActionState,
        allowedActions: [],
        routeLocked: true,
        fareAuthority: "external_platform",
        settlementAuthority: "external_platform",
        driverPayoutAuthority: "external_platform",
        requiresManualFallback: linkedOrder?.manualFallback.required ?? false,
        requiresReauth: linkedOrder
          ? this.resolveForwardedRequiresReauth(linkedOrder)
          : false,
        syncIssueSummary: linkedOrder
          ? this.resolveForwardedSyncIssueSummary(linkedOrder)
          : null,
        blockingReason: linkedOrder
          ? this.resolveForwardedBlockingReason(linkedOrder)
          : (blockingReason ??
            "此為外部平台轉派鏡像任務，不可由自營派單流程直接操作。"),
        pickupSummary: order?.pickup.address ?? null,
        dropoffSummary: order?.dropoff.address ?? null,
        orderSummary: order
          ? {
              ...(order.serviceSelection
                ? { serviceSelection: { ...order.serviceSelection } }
                : {}),
              orderId: order.orderId,
              serviceBucket: order.serviceBucket,
              serviceProductCode: order.serviceProductCode ?? null,
              businessDispatchSubtype: order.businessDispatchSubtype,
              dispatchSemantics: order.dispatchSemantics,
              fixedPrice: order.fixedPrice,
              quotedFare: order.quotedFare,
            }
          : null,
        deadlineAt:
          order?.dispatchTimeout?.timeoutAt ??
          order?.reservationWindowStart ??
          null,
        updatedAt: order?.updatedAt ?? this.resolveOwnedTaskUpdatedAt(task),
      };
    }

    return {
      ...(serviceSelection
        ? { serviceSelection: { ...serviceSelection } }
        : {}),
      taskId: task.taskId,
      orderId: task.orderId,
      orderDomain: "owned",
      sourcePlatform: "drts",
      platformDisplayName: DRTS_PLATFORM_DISPLAY_NAME,
      externalOrderId: null,
      nativeStatus: null,
      localStatus: task.status,
      driverActionState: this.resolveOwnedDriverActionState(task),
      allowedActions: this.resolveOwnedAllowedActions(task),
      routeLocked: false,
      fareAuthority: "drts",
      settlementAuthority: "drts",
      driverPayoutAuthority: "drts",
      requiresManualFallback: false,
      requiresReauth: false,
      syncIssueSummary: null,
      blockingReason,
      pickupSummary: order?.pickup.address ?? null,
      dropoffSummary: order?.dropoff.address ?? null,
      orderSummary: order
        ? {
            ...(order.serviceSelection
              ? { serviceSelection: { ...order.serviceSelection } }
              : {}),
            orderId: order.orderId,
            serviceBucket: order.serviceBucket,
            serviceProductCode: order.serviceProductCode ?? null,
            businessDispatchSubtype: order.businessDispatchSubtype,
            dispatchSemantics: order.dispatchSemantics,
            fixedPrice: order.fixedPrice,
            quotedFare: order.quotedFare,
          }
        : null,
      deadlineAt:
        order?.dispatchTimeout?.timeoutAt ??
        order?.reservationWindowStart ??
        null,
      updatedAt: order?.updatedAt ?? this.resolveOwnedTaskUpdatedAt(task),
    };
  }

  private hasDispatchedAcceptRelayClaim(
    order: ForwardedOrderRecord,
    driverId?: string,
  ): boolean {
    if (!driverId || order.status !== "broadcasted") {
      return false;
    }
    const claim = this.getAcceptRelayClaimForDriver(order, driverId);
    if (!claim) {
      return false;
    }
    return (
      claim.driverId === driverId &&
      claim.offerEpoch === this.resolveRestoredOfferEpoch(order) &&
      claim.state === "dispatched"
    );
  }

  private mapForwardedOrderToView(
    order: ForwardedOrderRecord,
    presence?: PlatformPresenceRecord | null,
    driverId?: string,
  ): UnifiedDriverTaskView {
    const serviceBucket = this.resolveServiceBucket(
      order.payload,
      order.authoritativeSnapshot,
    );
    const syncIssueSummary = this.resolveForwardedSyncIssueSummary(order);
    const isTerminal =
      order.status === "completed_synced" ||
      order.status === "lost_race" ||
      order.status === "cancelled_by_platform";
    const presenceMeta = !isTerminal
      ? this.resolvePresenceBlockMeta(
          presence,
          order.platformCode,
          this.hasPlatformPresenceAuthority(),
        )
      : {
          requiresReauth: false,
          cannotReceiveOrders: false,
          disabledReasonCode: undefined,
          blockingReason: null,
        };
    const requiresReauth =
      this.resolveForwardedRequiresReauth(order) || presenceMeta.requiresReauth;
    const blockingReason =
      this.resolveForwardedBlockingReason(order) ??
      (requiresReauth
        ? "需重新授權平台後才能繼續操作。"
        : order.status === "broadcasted" && presenceMeta.cannotReceiveOrders
          ? presenceMeta.blockingReason
          : null);

    const effectiveOfferEpoch = this.resolveRestoredOfferEpoch(order);
    const acceptDispatched = this.hasDispatchedAcceptRelayClaim(
      order,
      driverId,
    );

    return {
      taskId: order.mirrorOrderId,
      orderId: order.mirrorOrderId,
      orderDomain: "forwarded",
      sourcePlatform: order.platformCode,
      platformDisplayName: this.resolvePlatformDisplayName(order.platformCode),
      externalOrderId: order.externalOrderId,
      nativeStatus:
        order.status === "broadcasted"
          ? null
          : order.status === "sync_failed"
            ? "sync_failed"
            : this.resolveEffectiveLastNativeStatus(order),
      localStatus: order.status,
      driverActionState: acceptDispatched
        ? "awaiting_platform"
        : this.resolveForwardedDriverActionState(order),
      allowedActions: acceptDispatched
        ? []
        : this.resolveForwardedAllowedActions(order),
      routeLocked: true,
      fareAuthority: "external_platform",
      settlementAuthority: "external_platform",
      driverPayoutAuthority: "external_platform",
      requiresManualFallback: order.manualFallback.required,
      requiresReauth,
      syncIssueSummary,
      blockingReason,
      pickupSummary: this.extractForwardedSummary(order, [
        "pickupSummary",
        "pickupAddress",
        "pickup.address",
      ]),
      dropoffSummary: this.extractForwardedSummary(order, [
        "dropoffSummary",
        "dropoffAddress",
        "dropoff.address",
      ]),
      orderSummary: {
        orderId: order.mirrorOrderId,
        serviceBucket,
        serviceProductCode: null,
        businessDispatchSubtype: null,
        dispatchSemantics: order.dispatchSemantics,
        fixedPrice: false,
        quotedFare: null,
      },
      deadlineAt: null,
      ...(effectiveOfferEpoch > 0 ? { offerEpoch: effectiveOfferEpoch } : {}),
      updatedAt: order.updatedAt,
    };
  }

  private resolveOwnedDriverActionState(
    task: DriverTaskRecord,
  ): UnifiedDriverTaskView["driverActionState"] {
    switch (task.status) {
      case "pending_acceptance":
        return "action_required";
      case "accepted":
      case "enroute_pickup":
      case "arrived_pickup":
      case "on_trip":
        return "in_progress";
      case "proof_pending":
        return "blocked";
      case "completed":
        return "completed";
      case "rejected":
      case "cancelled":
        return "read_only";
    }
  }

  private resolveOwnedAllowedActions(
    task: DriverTaskRecord,
  ): DriverTaskAction[] {
    switch (task.status) {
      case "pending_acceptance":
        return ["accept", "reject"];
      case "accepted":
        return ["depart"];
      case "enroute_pickup":
        return ["arrived_pickup"];
      case "arrived_pickup":
        return ["start"];
      case "on_trip":
      case "proof_pending":
        return ["complete"];
      default:
        return [];
    }
  }

  private resolveOwnedBlockingReason(task: DriverTaskRecord) {
    const gate = task.complianceGates?.find(
      (candidate) => candidate.blocking || candidate.state !== "clear",
    );
    if (gate) {
      return gate.nextAction;
    }
    if (task.status === "proof_pending") {
      return "Completion proof must be submitted before the trip can close.";
    }
    return null;
  }

  private resolveOwnedTaskUpdatedAt(task: DriverTaskRecord) {
    return (
      task.completedAt ??
      task.startedAt ??
      task.arrivedPickupAt ??
      task.departedAt ??
      task.acceptedAt ??
      new Date(0).toISOString()
    );
  }

  private resolveForwardedDriverActionState(
    order: ForwardedOrderRecord,
  ): UnifiedDriverTaskView["driverActionState"] {
    if (order.manualFallback.required || order.status === "sync_failed") {
      return "blocked";
    }

    switch (order.status) {
      case "received":
      case "broadcasted":
        return "action_required";
      case "accept_pending":
        return "awaiting_platform";
      case "confirmed_by_platform":
        return "in_progress";
      case "lost_race":
      case "cancelled_by_platform":
        return "read_only";
      case "completed_synced":
        return "completed";
      default:
        return "completed";
    }
  }

  private resolveForwardedAllowedActions(
    order: ForwardedOrderRecord,
  ): DriverTaskAction[] {
    if (order.status === "broadcasted") {
      return ["accept", "reject"];
    }

    return [];
  }

  private resolveForwardedOutcomeFromStatus(
    status: ForwardedOrderRecord["status"],
  ): Exclude<ForwardedDriverActionOutcome, "rejected"> {
    switch (status) {
      case "accept_pending":
      case "confirmed_by_platform":
      case "completed_synced":
      case "lost_race":
      case "cancelled_by_platform":
      case "sync_failed":
        return status;
      case "broadcasted":
        return "accept_pending";
      case "received":
        return "sync_failed";
    }
  }

  private buildForwardedDriverActionResponse(
    action: Extract<DriverTaskAction, "accept" | "reject">,
    outcome: ForwardedDriverActionOutcome,
    order: ForwardedOrderRecord,
    driverId?: string,
  ): ForwardedDriverActionResponse {
    return {
      action,
      outcome,
      driverMessage: this.resolveForwardedDriverActionMessage(outcome),
      taskView:
        outcome === "rejected"
          ? null
          : this.mapForwardedOrderToView(order, undefined, driverId),
      managementCorrelationIds: {
        mirrorOrderId: order.mirrorOrderId,
        reconciliationJobId:
          order.reconciliationJob?.reconciliationJobId ?? null,
      },
    };
  }

  // The driver app shows driverMessage as-is, so it is short Traditional
  // Chinese. sync_failed does not pass manualFallback.reason through: that is
  // ops text and can hold a raw adapter error or English dispatch notes.
  private resolveForwardedDriverActionMessage(
    outcome: ForwardedDriverActionOutcome,
  ) {
    switch (outcome) {
      case "accept_pending":
        return "已送出接單，平台確認前請先不要出發。";
      case "confirmed_by_platform":
        return "平台已確認，可以前往上車點。";
      case "completed_synced":
        return "平台已完成這筆訂單，不需要再操作。";
      case "lost_race":
        return "平台已交給其他司機，不需要再操作。";
      case "cancelled_by_platform":
        return "平台已取消這筆訂單，請勿前往接送。";
      case "sync_failed":
        return "派車台正在確認平台結果，請先不要操作。";
      case "rejected":
        return "已婉拒這筆訂單。";
    }
  }

  // syncIssueSummary and blockingReason are shown to drivers as-is in the
  // driver app, so they are fixed Traditional Chinese sentences. They do not
  // pass through manualFallback.reason: that is ops text and can hold a raw
  // adapter error ("platform timeout") or English dispatch instructions.
  private resolveForwardedSyncIssueSummary(order: ForwardedOrderRecord) {
    if (order.manualFallback.required) {
      return "需由派車台協助處理。";
    }
    if (order.lastSyncError) {
      return order.lastSyncError.retryable
        ? "平台同步失敗，等待派車台處理。"
        : "平台同步失敗，需由派車台人工處理。";
    }
    if (order.reconciliationJob?.status === "queued") {
      return "訂單正在與平台核對中。";
    }
    return null;
  }

  private resolveForwardedBlockingReason(order: ForwardedOrderRecord) {
    if (order.manualFallback.required) {
      return "已改由派車台人工處理，請等候通知。";
    }
    if (order.status === "lost_race") {
      return "平台已指派給其他司機。";
    }
    if (order.status === "cancelled_by_platform") {
      return "外部平台已取消此訂單。";
    }
    if (order.status === "sync_failed") {
      return "派車台確認平台結果前，請先不要繼續。";
    }
    return null;
  }

  private resolveForwardedRequiresReauth(order: ForwardedOrderRecord) {
    const authSignals = [
      order.lastSyncError?.code,
      order.lastSyncError?.message,
      order.manualFallback.reason,
      typeof order.authoritativeSnapshot.authStatus === "string"
        ? order.authoritativeSnapshot.authStatus
        : null,
    ]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.toLowerCase());

    return authSignals.some(
      (value) =>
        value.includes("reauth") ||
        value.includes("auth") ||
        value.includes("token expired"),
    );
  }

  private resolvePlatformDisplayName(platformCode: PlatformCode) {
    return PLATFORM_CODE_REGISTRY[platformCode]?.displayName ?? platformCode;
  }

  private extractForwardedOperatorContext(order: ForwardedOrderRecord): {
    requestingOperatorId: string | null;
    operatingAuthorizationId: string | null;
    hasOperatorContext: boolean;
  } {
    const requestingOperatorId = this.extractForwardedSummary(order, [
      "requestingOperatorId",
      "operatorId",
      "operator.operatorId",
    ]);
    const operatingAuthorizationId = this.extractForwardedSummary(order, [
      "operatingAuthorizationId",
      "authorizationId",
      "operatingAuthorization.authorizationId",
    ]);
    return {
      requestingOperatorId,
      operatingAuthorizationId,
      hasOperatorContext: Boolean(
        requestingOperatorId || operatingAuthorizationId,
      ),
    };
  }

  private extractForwardedSummary(
    order: ForwardedOrderRecord,
    keys: readonly string[],
  ) {
    for (const key of keys) {
      const value =
        this.readStringPath(order.authoritativeSnapshot, key) ??
        this.readStringPath(order.payload, key);
      if (value) {
        return value;
      }
    }
    return null;
  }

  private readStringPath(
    source: Record<string, unknown>,
    path: string,
  ): string | null {
    const parts = path.split(".");
    let cursor: unknown = source;

    for (const part of parts) {
      if (!cursor || typeof cursor !== "object" || !(part in cursor)) {
        return null;
      }
      cursor = (cursor as Record<string, unknown>)[part];
    }

    return typeof cursor === "string" && cursor.trim() ? cursor : null;
  }

  private assertNonBlank(value: string, field: string) {
    if (!value.trim()) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "FIELD_REQUIRED",
        `${field} is required.`,
        {
          field,
        },
      );
    }
  }

  private recordAudit(
    input: Omit<AuditLogRecord, "auditId" | "createdAt" | "requestId"> & {
      auditId?: string;
    },
    requestId?: string,
  ): AuditLogRecord | undefined {
    const auditLogInput: Omit<
      AuditLogRecord,
      "auditId" | "createdAt" | "requestId"
    > & {
      auditId?: string;
      requestId?: string;
    } = {
      ...input,
    };
    if (requestId) {
      auditLogInput.requestId = requestId;
    }
    return this.auditNotificationService.recordAuditLog(auditLogInput);
  }

  /**
   * Awaits the repository's durable ACK (a confirmed DB round-trip, or an
   * immediate no-op in noDB mode) instead of firing persistence and moving on.
   * Rethrows after logging so lifecycle callers can tell an unconfirmed write
   * apart from a confirmed one and react honestly instead of publishing a
   * success audit/HTTP response for a change that never durably landed.
   */
  private async persistChanges(
    changes: PersistForwarderChanges,
    context: string,
  ): Promise<void> {
    if (!this.forwarderRepository) {
      return;
    }

    try {
      await this.forwarderRepository.persistChanges(changes);
    } catch (error) {
      this.forwarderRepository.reportPersistenceFailure(error, context);
      throw error;
    }
  }

  /**
   * Durable-ACK gate for the forwarded mirror command lifecycle: awaits the
   * canonical write for `draft` (a clone, not yet visible to any reader) and
   * only commits it into the live cache once that write actually lands —
   * readers (list/getOrder/driver task views) must never observe a draft
   * ahead of its ACK. If the write does not land, records the honest
   * degraded state (reusing the existing sync_failed/manual-fallback/
   * reconciliation vocabulary rather than inventing a new provider receipt)
   * and throws so the caller never publishes cache/audit/HTTP success for an
   * unconfirmed write. Retrying the same command re-targets the same
   * mirrorOrderId, so platformCode/externalOrderId/mirror identity and
   * snapshots survive. Must always be called from within `withLock` for
   * this order.
   *
   * `draft` may have been cloned from a canonical record whose
   * `lastSyncError` still carries a stale `mirrorWriteAckUncertain: true`
   * marker from an earlier, unrelated write that failed to durably commit
   * (see `isMirrorWriteAckUncertain`). This method builds the durable
   * `forwardedOrders` row from `draft` itself (callers must not pre-clone it
   * into `extraChanges`) specifically so that marker can be cleared here,
   * before the write happens, whenever it is stale: a write that is about to
   * durably land for `draft` right now makes any earlier "was this write
   * ACKed" uncertainty about that same cached content moot, and persisting
   * the marker unchanged would durably assert that this very write — the one
   * currently succeeding — was never ACKed. Leaving that until after
   * `persistChanges` resolves would be too late, since the row already
   * written to canonical storage (and reloaded verbatim on restart) would
   * still carry the stale marker.
   */
  private async persistOrFail(
    draft: ForwardedOrderRecord,
    extraChanges: Omit<PersistForwarderChanges, "forwardedOrders">,
    context: string,
    requestId?: string,
    acceptedDriverId?: string,
    offerEpoch?: number,
    conflictBaseline?: ForwardedOrderRecord,
    committedBaseline?: ForwardedOrderRecord,
    preBroadcastRetryEvent?: ForwardedPreBroadcastEventDescriptor | null,
    preconditionCheck?: (locked: ForwardedOrderRecord) => void,
    failedCommandAttempt?: FailedCommandAttemptMeta | null,
    shouldSkipLockedRow?: (locked: ForwardedOrderRecord) => boolean,
  ): Promise<ForwardedOrderRecord> {
    this.clearStaleMirrorWriteAckUncertainty(draft);
    const changes: PersistForwarderChanges = {
      ...extraChanges,
      forwardedOrders: [this.cloneOrder(draft)],
    };
    try {
      await this.persistChanges(changes, context);
    } catch (error) {
      if (error instanceof ApiRequestError) {
        throw error;
      }
      if (
        conflictBaseline &&
        error instanceof ForwardedOrderWriteConflictError
      ) {
        const progressed = await this.readLatestConflictingOrder(
          draft.mirrorOrderId,
          conflictBaseline,
        );
        if (progressed) {
          throw error;
        }
      }
      const detail = error instanceof Error ? error.message : String(error);
      const { persisted } = await this.markSyncFailed(
        draft,
        {
          errorCode: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
          errorMessage: `Durable persistence ACK was not received for ${context}: ${detail}`,
          retryable: true,
          manualFallbackReason:
            "Local mirror write was not durably confirmed; verify canonical state via readback/reconciliation before retrying.",
        },
        requestId,
        acceptedDriverId,
        offerEpoch,
        false,
        undefined,
        committedBaseline,
        preconditionCheck,
        preBroadcastRetryEvent,
        failedCommandAttempt,
        shouldSkipLockedRow,
      );
      throw new ApiRequestError(
        HttpStatus.BAD_GATEWAY,
        "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
        "Forwarded order mirror write was not durably acknowledged; manual readback/reconciliation is required before treating this as complete.",
        {
          orderId: draft.mirrorOrderId,
          context,
          persisted,
        },
        true,
      );
    }

    this.commitOrder(draft);
    return draft;
  }

  /**
   * `markSyncFailed` always commits its draft into the in-memory cache even
   * when the write recording that degraded state itself was not durably
   * ACKed (see its own doc comment) — the cache has to say *something*, and
   * silently keeping the pre-failure state would be worse. That means a
   * cache status of "sync_failed" alone is not proof the write landed; a
   * caller that is about to report success off the back of that status must
   * also check whether the specific failure it caught carries an explicit
   * `persisted: false` marker (attached by `relayDriverAccept`'s failure
   * branches) before treating it as confirmed.
   */
  private isPersistenceUncertainError(error: unknown): boolean {
    if (!(error instanceof ApiRequestError)) {
      return false;
    }
    const response = error.getResponse();
    if (!response || typeof response !== "object") {
      return false;
    }
    const details = (
      response as { error?: { details?: Record<string, unknown> } }
    ).error?.details;
    return details?.persisted === false;
  }

  /**
   * Whether `order`'s cached `lastSyncError` reflects a write that itself
   * was never durably ACKed. This is deliberately *not* `lastSyncError?.code
   * === "FORWARDER_PERSISTENCE_ACK_UNCERTAIN"`: `persistOrFail`'s fallback
   * always records that same code as the *cause* it is falling back to
   * sync_failed for, even when that fallback write goes on to land
   * successfully. Reusing the code for both meanings would make an already
   * durably-confirmed sync_failed order look permanently uncertain on every
   * later read. The explicit `mirrorWriteAckUncertain` payload marker (set
   * only inside `markSyncFailed`'s own failure branch) tracks just the
   * write's own outcome, independent of why it was attempted.
   */
  private isMirrorWriteAckUncertain(order: ForwardedOrderRecord): boolean {
    return order.lastSyncError?.payload?.mirrorWriteAckUncertain === true;
  }

  private hasPersistedProgressedBeyondUncertainBaseline(
    local: ForwardedOrderRecord,
    persisted: ForwardedOrderRecord,
    localEpoch: number,
    persistedEpoch: number,
  ): boolean {
    if (persistedEpoch > localEpoch) {
      return true;
    }
    if (persistedEpoch < localEpoch) {
      return false;
    }
    if (persisted.updatedAt > local.updatedAt) {
      return true;
    }
    const localNative = this.readCommittedNativeEventOrderState(local);
    const persistedNative = this.readCommittedNativeEventOrderState(persisted);
    if (persistedNative && !localNative) {
      return true;
    }
    if (persistedNative && localNative) {
      if (persistedNative.outcome !== localNative.outcome) {
        return true;
      }
      if (
        persistedNative.maxSequence !== null &&
        (localNative.maxSequence === null ||
          persistedNative.maxSequence > localNative.maxSequence)
      ) {
        return true;
      }
      if (
        persistedNative.maxOccurredAtKey !== null &&
        (localNative.maxOccurredAtKey === null ||
          persistedNative.maxOccurredAtKey > localNative.maxOccurredAtKey)
      ) {
        return true;
      }
      const localSeen = new Set(localNative.seenEventRefs);
      if (persistedNative.seenEventRefs.some((ref) => !localSeen.has(ref))) {
        return true;
      }
      const localSeenReqs = new Set(localNative.seenSyncRequestKeys ?? []);
      if (
        (persistedNative.seenSyncRequestKeys ?? []).some(
          (req) => !localSeenReqs.has(req),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Clears a stale `mirrorWriteAckUncertain` marker (see
   * `isMirrorWriteAckUncertain`) on `draft` in place, if present. Only
   * `markSyncFailed`'s own failure branch may set this marker back to `true`
   * for its own write; every other command that carries a cloned
   * `lastSyncError` forward (e.g. `engageManualFallback`, which does not
   * otherwise touch `lastSyncError`) must not durably re-assert an old
   * write's uncertainty once a *different*, later write for this same draft
   * is itself about to be durably ACKed.
   */
  private clearStaleMirrorWriteAckUncertainty(draft: ForwardedOrderRecord) {
    if (draft.lastSyncError?.payload?.mirrorWriteAckUncertain === true) {
      draft.lastSyncError = {
        ...draft.lastSyncError,
        payload: {
          ...draft.lastSyncError.payload,
          mirrorWriteAckUncertain: false,
        },
      };
    }
  }

  /**
   * Per-identity mutation mutex (see `orderLocks`). Standard promise-chain
   * mutex: each waiter's gate resolves only when the previous holder's `fn`
   * has fully finished (including its own commit), so at most one critical
   * section per identity runs at a time, and a later-queued caller always
   * observes whatever the earlier one committed.
   */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.activeOrderLockCount.set(
      key,
      (this.activeOrderLockCount.get(key) ?? 0) + 1,
    );
    const previous = this.orderLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.orderLocks.set(
      key,
      previous.then(() => gate),
    );
    await previous;
    try {
      return await fn();
    } finally {
      const nextCount = (this.activeOrderLockCount.get(key) ?? 1) - 1;
      if (nextCount <= 0) {
        this.activeOrderLockCount.delete(key);
      } else {
        this.activeOrderLockCount.set(key, nextCount);
      }
      release();
    }
  }

  /**
   * Publishes `order` as canonical: replaces its live array entry (or
   * inserts it, for a brand-new mirror) so subsequent reads observe it. Only
   * ever called after a durable ACK (or, for the terminal best-effort
   * sync_failed recording, after that write has been attempted) — never
   * before, per the cache/HTTP read publication gate.
   */
  private commitOrder(order: ForwardedOrderRecord) {
    const index = this.forwardedOrders.findIndex(
      (candidate) => candidate.mirrorOrderId === order.mirrorOrderId,
    );
    if (index === -1) {
      this.forwardedOrders = [order, ...this.forwardedOrders];
      return;
    }
    const next = [...this.forwardedOrders];
    next[index] = order;
    this.forwardedOrders = next;
  }
}
