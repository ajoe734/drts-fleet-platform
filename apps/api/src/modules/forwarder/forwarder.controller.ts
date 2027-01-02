import { randomUUID } from "node:crypto";
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Optional,
  Param,
  Post,
  Query,
} from "@nestjs/common";

import type {
  ActionReceipt,
  AuditLogRecord,
  BroadcastForwardedOrderCommand,
  CompleteForwarderReconciliationCommand,
  DriverForwardedOrderAcceptCommand,
  DriverForwardedOrderRejectCommand,
  DriverMatchingSuppression,
  EngageForwarderManualFallbackCommand,
  ForwardedDriverActionResponse,
  IngestExternalOrderCommand,
  PlatformCode,
  PlatformPresenceRecord,
  ReportForwarderSyncFailureCommand,
  RelayDriverAcceptCommand,
  SyncForwardedOrderStatusCommand,
  UnifiedDriverTaskView,
} from "@drts/contracts";

import { toActionReceipt } from "../../common/action-receipt";
import {
  ApiRequestError,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import { generateDeterministicUuid } from "../../common/durable-identity";
import {
  CurrentIdentity,
  RequireRealms,
  RequireScopes,
} from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { buildUiRefreshMetadata } from "../../common/ui-read-model";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  buildTaskAvailableActions,
  deriveDriverOpsInstructions,
  doesMatchingSuppressionApply,
  hasApplicableActiveMatchingSuppression,
  hasDriverWriteScope,
  resolveAuditLogActorType,
} from "../incident/driver-ops-instruction";
import { RegulatoryRegistryService } from "../regulatory-registry/regulatory-registry.service";
import { ForwarderService } from "./forwarder.service";

type ForwarderDispatchCommandWithOfferEpoch<T> = T & {
  expectedOfferEpoch?: number;
  expectedUpdatedAt?: string;
  expectedReconciliationJobId?: string;
};

@Controller()
export class ForwarderController {
  constructor(
    private readonly forwarderService: ForwarderService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    private readonly regulatoryRegistryService?: RegulatoryRegistryService,
    @Optional()
    private readonly platformPresenceService?: {
      getDriverPlatformPresenceForForwarder?: (
        driverId: string,
        platformCode: PlatformCode,
      ) =>
        | Promise<PlatformPresenceRecord | null>
        | PlatformPresenceRecord
        | null;
    },
  ) {}

  private async resolveDriverPlatformPresence(
    driverId: string,
    platformCode: string | null | undefined,
  ): Promise<PlatformPresenceRecord | null> {
    if (!platformCode || platformCode === "drts") {
      return null;
    }
    if (
      typeof this.platformPresenceService
        ?.getDriverPlatformPresenceForForwarder === "function"
    ) {
      return await this.platformPresenceService.getDriverPlatformPresenceForForwarder(
        driverId,
        platformCode as PlatformCode,
      );
    }
    const serviceReads = this.forwarderService as unknown as {
      getDriverPlatformPresence?: (
        targetDriverId: string,
        targetPlatformCode: PlatformCode,
      ) => Promise<PlatformPresenceRecord | null>;
    };
    if (typeof serviceReads.getDriverPlatformPresence === "function") {
      return await serviceReads.getDriverPlatformPresence(
        driverId,
        platformCode as PlatformCode,
      );
    }
    return null;
  }

  private hasPlatformPresenceAuthority(): boolean {
    if (
      typeof this.platformPresenceService
        ?.getDriverPlatformPresenceForForwarder === "function"
    ) {
      return true;
    }
    const serviceReads = this.forwarderService as unknown as {
      hasPlatformPresenceAuthority?: () => boolean;
    };
    return serviceReads.hasPlatformPresenceAuthority?.() === true;
  }

  private resolvePlatformPresenceBlockMeta(
    presence: PlatformPresenceRecord | null | undefined,
    platformCode?: string | null,
    hasPresenceAuthority = false,
  ): {
    requiresReauth: boolean;
    platformCannotReceiveOrders: boolean;
    platformBlockedReasonCode?: string;
    blockingReason?: string;
  } {
    if (!presence) {
      if (hasPresenceAuthority && platformCode === "forwarder_sandbox") {
        return {
          requiresReauth: false,
          platformCannotReceiveOrders: true,
          platformBlockedReasonCode: "PLATFORM_ACCOUNT_NOT_BOUND",
          blockingReason: "尚未綁定外部平台帳號，暫無法接受此平台訂單。",
        };
      }
      return {
        requiresReauth: false,
        platformCannotReceiveOrders: false,
      };
    }
    const requiresReauth = Boolean(
      presence.bindingState === "reauth_required" || presence.reauthRequired,
    );
    const cannotReceiveOrders = presence.canReceiveOrders === false;
    if (requiresReauth) {
      return {
        requiresReauth: true,
        platformCannotReceiveOrders: true,
        platformBlockedReasonCode: "PLATFORM_REAUTH_REQUIRED",
        blockingReason: "需重新授權平台後才能繼續操作。",
      };
    }
    if (presence.bindingState === "not_bound") {
      return {
        requiresReauth: false,
        platformCannotReceiveOrders: true,
        platformBlockedReasonCode: "PLATFORM_ACCOUNT_NOT_BOUND",
        blockingReason: "尚未綁定外部平台帳號，暫無法接受此平台訂單。",
      };
    }
    if (
      presence.bindingState === "bound_offline" ||
      presence.status === "offline"
    ) {
      return {
        requiresReauth: false,
        platformCannotReceiveOrders: true,
        platformBlockedReasonCode: "PLATFORM_OFFLINE",
        blockingReason: "外部平台目前未上線，暫無法接受此平台訂單。",
      };
    }
    if (cannotReceiveOrders) {
      return {
        requiresReauth: false,
        platformCannotReceiveOrders: true,
        platformBlockedReasonCode: "PLATFORM_CANNOT_RECEIVE_ORDERS",
        blockingReason: "外部平台目前無法接收此平台訂單。",
      };
    }
    return {
      requiresReauth: false,
      platformCannotReceiveOrders: false,
    };
  }

  private hasDriverWriteScope(
    identity: BootstrapRequestIdentity | null,
  ): boolean {
    return hasDriverWriteScope(identity);
  }

  private async loadMatchingSuppressions(
    driverId: string,
    identity: BootstrapRequestIdentity | null,
  ): Promise<DriverMatchingSuppression[]> {
    const audience: "driver" | "ops" =
      identity?.realm === "driver" ||
      identity?.actorType === "driver_user" ||
      !identity
        ? "driver"
        : "ops";
    await this.regulatoryRegistryService?.prepareMatchingSuppressions?.(
      driverId,
    );
    return (
      this.regulatoryRegistryService?.getPublicMatchingSuppressions?.(
        driverId,
        audience,
      ) ?? []
    );
  }

  private resolveOrderSuppressionScope(
    orderId: string,
    view?: UnifiedDriverTaskView | null,
  ): { platformCode: string | null; serviceBucket: string | null } {
    let order: {
      platformCode?: string;
      payload?: Record<string, unknown>;
      authoritativeSnapshot?: Record<string, unknown>;
    } | null = null;
    const serviceReads = this.forwarderService as unknown as {
      getOrder?: (id: string) => {
        platformCode?: string;
        payload?: Record<string, unknown>;
        authoritativeSnapshot?: Record<string, unknown>;
      };
    };
    if (typeof serviceReads.getOrder === "function") {
      try {
        order = serviceReads.getOrder(orderId);
      } catch {
        order = null;
      }
    }
    const rawBucket =
      view?.orderSummary?.serviceBucket ??
      (order?.payload?.serviceBucket as string | undefined) ??
      (order?.authoritativeSnapshot?.serviceBucket as string | undefined) ??
      null;
    const serviceBucket =
      view?.orderSummary?.serviceBucket ??
      (rawBucket === "business_dispatch"
        ? "business_dispatch"
        : order
          ? "standard_taxi"
          : null);
    return {
      platformCode: view?.sourcePlatform ?? order?.platformCode ?? null,
      serviceBucket,
    };
  }

  private enrichTaskView(
    view: UnifiedDriverTaskView,
    driverId: string,
    suppressions: readonly DriverMatchingSuppression[],
    identity: BootstrapRequestIdentity | null,
    presence?: PlatformPresenceRecord | null,
  ): UnifiedDriverTaskView {
    const scopeTarget = this.resolveOrderSuppressionScope(view.taskId, view);
    const isSuppressed = hasApplicableActiveMatchingSuppression(
      suppressions,
      scopeTarget,
    );
    const applicableSuppressions = suppressions.filter((item) =>
      doesMatchingSuppressionApply(item, scopeTarget),
    );
    const isDriverWriter = this.hasDriverWriteScope(identity);
    const isTerminal =
      view.localStatus === "completed_synced" ||
      view.localStatus === "lost_race" ||
      view.localStatus === "cancelled_by_platform" ||
      view.localStatus === "completed";
    const presenceMeta =
      view.orderDomain === "forwarded" && !isTerminal
        ? this.resolvePlatformPresenceBlockMeta(
            presence,
            view.sourcePlatform,
            this.hasPlatformPresenceAuthority(),
          )
        : { requiresReauth: false, platformCannotReceiveOrders: false };
    const presenceBlockingReason = presenceMeta.requiresReauth
      ? (presenceMeta.blockingReason ?? null)
      : view.localStatus === "broadcasted" &&
          presenceMeta.platformCannotReceiveOrders
        ? (presenceMeta.blockingReason ?? null)
        : null;
    const effectiveView: UnifiedDriverTaskView = {
      ...view,
      ...(presenceMeta.requiresReauth ? { requiresReauth: true } : {}),
      ...(presenceBlockingReason && !view.blockingReason
        ? { blockingReason: presenceBlockingReason }
        : {}),
    };
    const availableActions = buildTaskAvailableActions(effectiveView, {
      isSuppressed,
      isDriverWriter,
      platformCannotReceiveOrders: presenceMeta.platformCannotReceiveOrders,
      ...(presenceMeta.platformBlockedReasonCode
        ? { platformBlockedReasonCode: presenceMeta.platformBlockedReasonCode }
        : {}),
    });
    const enrichedView: UnifiedDriverTaskView = {
      ...effectiveView,
      availableActions,
    };
    const opsInstructions = deriveDriverOpsInstructions({
      driverId,
      suppressions: applicableSuppressions,
      tasks: [enrichedView],
      audience: "driver",
      isDriverWriter,
    }).filter((inst) => !inst.taskId || inst.taskId === view.taskId);
    return {
      ...enrichedView,
      opsInstructions,
    };
  }

  private mapForwardedOutcomeToReceiptStatus(
    action: ForwardedDriverActionResponse["action"],
    outcome: ForwardedDriverActionResponse["outcome"],
  ): ActionReceipt["status"] {
    if (action === "reject") {
      return outcome === "rejected" ? "completed" : "failed";
    }
    switch (outcome) {
      case "confirmed_by_platform":
      case "completed_synced":
        return "completed";
      case "accept_pending":
        return "accepted";
      case "lost_race":
      case "cancelled_by_platform":
      case "sync_failed":
      case "rejected":
        return "failed";
      default:
        return "completed";
    }
  }

  private resolveForwardedActionReceipt(
    actionName: string,
    taskId: string,
    driverId: string,
    result: ForwardedDriverActionResponse,
    identity: BootstrapRequestIdentity | null,
    resolvedRequestId: string,
    allowFallbackAudit = true,
    canonicalRequestId?: string | null,
    options?: {
      boundAudit?: {
        auditId: string;
        requestId: string;
        actionName: string;
        driverId: string;
        offerEpoch: number;
        actorType?: AuditLogRecord["actorType"];
        tenantId?: string | null;
        createdAt?: string;
      } | null;
      offerEpoch?: number;
    },
  ): ActionReceipt | undefined {
    if (!this.auditNotificationService) {
      return undefined;
    }
    const allowedAuditActionNames =
      actionName === "driver_accept_forwarded_order"
        ? new Set([
            actionName,
            "relay_driver_accept",
            "mark_forwarder_sync_failed",
          ])
        : actionName === "driver_reject_forwarded_order"
          ? new Set([actionName, "reject_forwarded_order"])
          : new Set([actionName]);
    const hasServiceAuditBinding =
      typeof (
        this.forwarderService as unknown as {
          getDriverActionAudit?: unknown;
        }
      ).getDriverActionAudit === "function";
    const auditLogs = this.auditNotificationService.getAuditLogsSnapshot?.();
    const existing = options?.boundAudit
      ? auditLogs?.find(
          (entry) =>
            entry.auditId === options.boundAudit!.auditId &&
            allowedAuditActionNames.has(entry.actionName) &&
            entry.actorId === driverId &&
            (entry.resourceId === taskId ||
              entry.resourceId ===
                result.managementCorrelationIds?.mirrorOrderId),
        )
      : hasServiceAuditBinding
        ? undefined
        : auditLogs?.find(
            (entry) =>
              allowedAuditActionNames.has(entry.actionName) &&
              (entry.requestId === resolvedRequestId ||
                (Boolean(canonicalRequestId) &&
                  entry.requestId === canonicalRequestId)) &&
              (entry.actorId === driverId ||
                entry.actorId === (identity?.actorId ?? driverId)) &&
              (entry.resourceId === taskId ||
                entry.resourceId ===
                  result.managementCorrelationIds?.mirrorOrderId),
          );
    const boundAuditFallback: AuditLogRecord | null =
      !existing &&
      options?.boundAudit &&
      allowedAuditActionNames.has(options.boundAudit.actionName)
        ? {
            auditId: options.boundAudit.auditId,
            requestId: options.boundAudit.requestId,
            actorId: options.boundAudit.driverId,
            actorType:
              options.boundAudit.actorType ??
              resolveAuditLogActorType(identity?.actorType),
            tenantId: options.boundAudit.tenantId ?? identity?.tenantId ?? null,
            moduleName: "forwarder",
            actionName: options.boundAudit.actionName,
            resourceType: "forwarded_order",
            resourceId:
              result.managementCorrelationIds?.mirrorOrderId ?? taskId,
            newValuesSummary: {
              outcome: result.outcome,
              action: result.action,
            },
            createdAt:
              options.boundAudit.createdAt ??
              result.taskView?.updatedAt ??
              new Date().toISOString(),
          }
        : null;
    const resolvedAudit = existing ?? boundAuditFallback;
    if (!resolvedAudit && !allowFallbackAudit) {
      return undefined;
    }
    const actorType = resolveAuditLogActorType(identity?.actorType);
    const fallbackActorId = identity?.actorId ?? driverId;
    const auditLog =
      resolvedAudit ??
      this.auditNotificationService.recordAuditLog({
        auditId: generateDeterministicUuid(
          "audit_log",
          `forwarder:${actionName}:forwarded_order:${taskId}:${fallbackActorId}:epoch:${options?.offerEpoch ?? 0}:${resolvedRequestId}`,
        ),
        actorId: fallbackActorId,
        actorType,
        tenantId: identity?.tenantId ?? null,
        moduleName: "forwarder",
        actionName,
        resourceType: "forwarded_order",
        resourceId: taskId,
        requestId: resolvedRequestId,
        newValuesSummary: {
          outcome: result.outcome,
          action: result.action,
        },
      });
    return {
      ...toActionReceipt({
        auditLog,
        actionId: resolvedRequestId,
        status: this.mapForwardedOutcomeToReceiptStatus(
          result.action,
          result.outcome,
        ),
        message: result.driverMessage,
      }),
      requestId: auditLog.requestId,
      actorId: auditLog.actorId,
      actorType: auditLog.actorType,
      tenantId: auditLog.tenantId,
      actionName,
      createdAt: auditLog.createdAt,
    };
  }

  private getOrderOfferEpoch(taskId: string): number | undefined {
    const service = this.forwarderService as unknown as {
      getOrderOfferEpoch?: (id: string) => number;
    };
    return typeof service.getOrderOfferEpoch === "function"
      ? service.getOrderOfferEpoch(taskId)
      : undefined;
  }

  private hasLocallyKnownForwardedOrder(taskId: string): boolean {
    const service = this.forwarderService as unknown as {
      hasLocallyKnownForwardedOrder?: (id: string) => boolean;
    };
    return typeof service.hasLocallyKnownForwardedOrder === "function"
      ? service.hasLocallyKnownForwardedOrder(taskId)
      : false;
  }

  private parseClientExpectedOfferEpoch(value: unknown): number | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      throw new ApiRequestError(
        HttpStatus.BAD_REQUEST,
        "INVALID_OFFER_EPOCH",
        "expectedOfferEpoch must be a positive integer.",
        { expectedOfferEpoch: value },
      );
    }
    return value;
  }

  private parseClientOptionalOfferEpoch(value: unknown): number | undefined {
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

  private parseClientOptionalExpectedUpdatedAt(
    value: unknown,
  ): string | undefined {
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

  private parseClientOptionalExpectedReconciliationJobId(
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

  private async assertDriverCanPerformForwardedAction(
    taskId: string,
    driverId: string,
    action: "accept" | "reject",
    identity: BootstrapRequestIdentity | null,
    options?: {
      allowViewNotFoundPassthrough?: boolean;
      expectedOfferEpoch?: number;
    },
  ): Promise<{ wasBroadcasted: boolean; offerEpoch: number | undefined }> {
    const serviceReads = this.forwarderService as unknown as {
      getDriverTaskViewForReadWithOfferEpoch?: (
        targetDriverId: string,
        targetTaskId: string,
        readOptions?: { allowViewNotFoundPassthrough?: boolean },
      ) => Promise<{
        view: UnifiedDriverTaskView | null;
        offerEpoch: number | undefined;
        viewNotFoundPassthrough?: boolean;
      }>;
      getDriverTaskViewForRead?: (
        targetDriverId: string,
        targetTaskId: string,
      ) => Promise<UnifiedDriverTaskView> | UnifiedDriverTaskView;
      getDriverTaskView?: (
        targetDriverId: string,
        targetTaskId: string,
      ) => UnifiedDriverTaskView;
    };
    let currentView: UnifiedDriverTaskView | null = null;
    let offerEpoch: number | undefined;
    if (
      typeof serviceReads.getDriverTaskViewForReadWithOfferEpoch === "function"
    ) {
      const readResult =
        await serviceReads.getDriverTaskViewForReadWithOfferEpoch(
          driverId,
          taskId,
          options,
        );
      offerEpoch = readResult.offerEpoch;
      if (readResult.viewNotFoundPassthrough) {
        return { wasBroadcasted: false, offerEpoch };
      }
      currentView = readResult.view;
    } else {
      const wasLocallyKnownBeforeRead =
        this.hasLocallyKnownForwardedOrder(taskId);
      const preReadOfferEpoch = this.getOrderOfferEpoch(taskId);
      try {
        currentView =
          typeof serviceReads.getDriverTaskViewForRead === "function"
            ? await serviceReads.getDriverTaskViewForRead(driverId, taskId)
            : typeof serviceReads.getDriverTaskView === "function"
              ? serviceReads.getDriverTaskView(driverId, taskId)
              : null;
      } catch (error) {
        if (
          options?.allowViewNotFoundPassthrough &&
          error instanceof ApiRequestError &&
          error.code === "DRIVER_TASK_VIEW_NOT_FOUND"
        ) {
          return {
            wasBroadcasted: false,
            offerEpoch: wasLocallyKnownBeforeRead
              ? preReadOfferEpoch
              : this.getOrderOfferEpoch(taskId),
          };
        }
        throw error;
      }
      offerEpoch = wasLocallyKnownBeforeRead
        ? preReadOfferEpoch
        : this.getOrderOfferEpoch(taskId);
    }

    if (
      options?.expectedOfferEpoch !== undefined &&
      offerEpoch !== undefined &&
      offerEpoch > 0 &&
      options.expectedOfferEpoch !== offerEpoch
    ) {
      throw new ApiRequestError(
        HttpStatus.CONFLICT,
        "FORWARDED_OFFER_SUPERSEDED",
        "Forwarded offer was re-dispatched while local action was in flight.",
        {
          orderId: taskId,
          driverId,
          offerEpoch: options.expectedOfferEpoch,
          currentOfferEpoch: offerEpoch,
        },
      );
    }

    const boundOfferEpoch = options?.expectedOfferEpoch ?? offerEpoch;

    if (currentView && currentView.localStatus !== "broadcasted") {
      return { wasBroadcasted: false, offerEpoch: boundOfferEpoch };
    }

    const isDriverWriter = this.hasDriverWriteScope(identity);
    if (
      action === "accept" &&
      currentView &&
      currentView.orderDomain === "forwarded" &&
      currentView.localStatus === "broadcasted" &&
      currentView.driverActionState === "awaiting_platform"
    ) {
      if (!isDriverWriter) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "ACTION_NOT_AUTHORIZED",
          "Accept action is currently disabled for this order.",
          {
            driverId,
            taskId,
            action,
            disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
          },
        );
      }
      return { wasBroadcasted: true, offerEpoch: boundOfferEpoch };
    }

    const scopeTarget = this.resolveOrderSuppressionScope(taskId, currentView);
    const presence = await this.resolveDriverPlatformPresence(
      driverId,
      scopeTarget.platformCode,
    );
    const presenceMeta = this.resolvePlatformPresenceBlockMeta(
      presence,
      scopeTarget.platformCode,
      this.hasPlatformPresenceAuthority(),
    );
    const matchingSuppressions = await this.loadMatchingSuppressions(
      driverId,
      identity,
    );
    const isSuppressed = hasApplicableActiveMatchingSuppression(
      matchingSuppressions,
      scopeTarget,
    );
    const effectiveView = currentView
      ? {
          ...currentView,
          requiresReauth:
            currentView.requiresReauth || presenceMeta.requiresReauth,
          blockingReason:
            currentView.blockingReason ??
            (presenceMeta.requiresReauth ||
            presenceMeta.platformCannotReceiveOrders
              ? (presenceMeta.blockingReason ?? null)
              : null),
        }
      : {
          orderDomain: "forwarded" as const,
          localStatus: "broadcasted" as const,
          allowedActions: ["accept", "reject"] as ("accept" | "reject")[],
          requiresManualFallback: false,
          requiresReauth: presenceMeta.requiresReauth,
          blockingReason: presenceMeta.blockingReason ?? null,
        };
    const availableActions = buildTaskAvailableActions(effectiveView, {
      isSuppressed,
      isDriverWriter,
      platformCannotReceiveOrders: presenceMeta.platformCannotReceiveOrders,
      ...(presenceMeta.platformBlockedReasonCode
        ? { platformBlockedReasonCode: presenceMeta.platformBlockedReasonCode }
        : {}),
    });
    const actionDescriptor = availableActions.find(
      (item) => item.action === action,
    );
    if (!actionDescriptor || !actionDescriptor.enabled) {
      if (
        action === "accept" &&
        (isSuppressed ||
          actionDescriptor?.disabledReasonCode === "MATCHING_SUPPRESSED")
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "MATCHING_SUPPRESSED",
          "Driver has an active matching suppression and cannot accept this order.",
          {
            driverId,
            taskId,
            disabledReasonCode: "MATCHING_SUPPRESSED",
          },
        );
      }
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "ACTION_NOT_AUTHORIZED",
        `${action === "accept" ? "Accept" : "Reject"} action is currently disabled for this order.`,
        {
          driverId,
          taskId,
          action,
          disabledReasonCode:
            actionDescriptor?.disabledReasonCode ?? "ACTION_DISABLED",
        },
      );
    }

    return { wasBroadcasted: true, offerEpoch: boundOfferEpoch };
  }

  private resolveDriverId(
    identity: BootstrapRequestIdentity | null,
    requestedDriverId?: string,
  ) {
    if (identity?.realm === "driver" && identity.actorId) {
      return identity.actorId;
    }

    if (identity?.actorType === "driver_user" && identity.actorId) {
      return identity.actorId;
    }

    const normalizedDriverId = requestedDriverId?.trim();
    if (normalizedDriverId) {
      return normalizedDriverId;
    }

    throw new ApiRequestError(
      HttpStatus.BAD_REQUEST,
      "DRIVER_ID_REQUIRED",
      "driverId query is required when the caller is not a driver bootstrap identity.",
    );
  }

  @Post("forwarder/orders/inbound")
  async ingestInboundOrder(
    @Body() command: IngestExternalOrderCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.forwarderService.ingestExternalOrder(command, requestId),
      requestId,
    );
  }

  @Post("forwarder/webhooks/grab-taiwan")
  async ingestGrabTaiwanWebhook(
    @Body() payload: Record<string, unknown>,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.forwarderService.ingestGrabTaiwanWebhook(
        payload,
        headers,
        requestId,
      ),
      requestId,
    );
  }

  @Get("forwarder/orders")
  async listForwardedOrders(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: await this.forwarderService.listOrdersForRead(),
      },
      requestId,
    );
  }

  @Get("driver/task-views")
  @RequireRealms("system", "driver")
  @RequireScopes("dispatch:read")
  async listDriverTaskViews(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const [items, matchingSuppressions] = await Promise.all([
      this.forwarderService.listDriverTaskViewsForRead(driverId),
      this.loadMatchingSuppressions(driverId, identity),
    ]);
    const presenceByPlatform = new Map<string, PlatformPresenceRecord | null>();
    for (const item of items) {
      if (
        item.orderDomain === "forwarded" &&
        item.sourcePlatform &&
        item.sourcePlatform !== "drts" &&
        !presenceByPlatform.has(item.sourcePlatform)
      ) {
        presenceByPlatform.set(
          item.sourcePlatform,
          await this.resolveDriverPlatformPresence(
            driverId,
            item.sourcePlatform,
          ),
        );
      }
    }
    const enrichedItems = items.map((item) =>
      this.enrichTaskView(
        item,
        driverId,
        matchingSuppressions,
        identity,
        item.orderDomain === "forwarded" && item.sourcePlatform
          ? (presenceByPlatform.get(item.sourcePlatform) ?? null)
          : null,
      ),
    );
    const opsInstructions = deriveDriverOpsInstructions({
      driverId,
      suppressions: matchingSuppressions,
      tasks: enrichedItems,
      audience: "driver",
      isDriverWriter: this.hasDriverWriteScope(identity),
    });
    return toApiSuccessEnvelope(
      {
        items: enrichedItems,
        // `/driver/task-views` backs `/jobs`'s task inbox, documented as
        // refresh tier T3 Medium (15s) in
        // driver-app-design-handoff-packet-20260525.md §3.2 / §5.2.
        refresh: buildUiRefreshMetadata({ staleAfterMs: 15_000 }),
        opsInstructions,
        matchingSuppressions,
      },
      requestId,
    );
  }

  @Get("driver/task-views/:taskId")
  @RequireRealms("system", "driver")
  @RequireScopes("dispatch:read")
  async getDriverTaskView(
    @Param("taskId") taskId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const driverId = this.resolveDriverId(identity, requestedDriverId);
    const [view, matchingSuppressions] = await Promise.all([
      this.forwarderService.getDriverTaskViewForRead(driverId, taskId),
      this.loadMatchingSuppressions(driverId, identity),
    ]);
    const presence =
      view.orderDomain === "forwarded"
        ? await this.resolveDriverPlatformPresence(
            driverId,
            view.sourcePlatform,
          )
        : null;
    const enriched = this.enrichTaskView(
      view,
      driverId,
      matchingSuppressions,
      identity,
      presence,
    );
    return toApiSuccessEnvelope(
      {
        ...enriched,
        matchingSuppressions,
        // `/driver/task-views/:taskId` backs `/trip`'s single active-task
        // detail, documented as refresh tier T1 Fast (3s) in
        // driver-app-design-handoff-packet-20260525.md §3.2 / §5.3.
        refresh: buildUiRefreshMetadata({ staleAfterMs: 3_000 }),
      },
      requestId,
    );
  }

  @Post("driver/forwarded-orders/:taskId/accept")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async acceptForwardedOrder(
    @Param("taskId") taskId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Body() command: DriverForwardedOrderAcceptCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    const driverId = this.resolveDriverId(identity, command.driverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const clientOfferEpoch = this.parseClientExpectedOfferEpoch(
      command?.expectedOfferEpoch,
    );
    const { wasBroadcasted, offerEpoch } =
      await this.assertDriverCanPerformForwardedAction(
        taskId,
        driverId,
        "accept",
        identity,
        clientOfferEpoch !== undefined
          ? { expectedOfferEpoch: clientOfferEpoch }
          : undefined,
      );
    const result =
      offerEpoch !== undefined
        ? await this.forwarderService.acceptForwardedOrder(
            taskId,
            driverId,
            resolvedRequestId,
            offerEpoch,
          )
        : await this.forwarderService.acceptForwardedOrder(
            taskId,
            driverId,
            resolvedRequestId,
          );
    const matchingSuppressions = await this.loadMatchingSuppressions(
      driverId,
      identity,
    );
    const enrichedTaskView = result.taskView
      ? this.enrichTaskView(
          result.taskView,
          driverId,
          matchingSuppressions,
          identity,
          result.taskView.orderDomain === "forwarded"
            ? await this.resolveDriverPlatformPresence(
                driverId,
                result.taskView.sourcePlatform,
              )
            : null,
        )
      : null;
    const canonicalAcceptRequestId =
      this.forwarderService.getCanonicalAcceptRequestId?.(
        taskId,
        driverId,
        offerEpoch,
      ) ?? null;
    const boundAcceptAudit =
      (
        this.forwarderService as unknown as {
          getDriverActionAudit?: (
            orderId: string,
            targetDriverId: string,
            action: "accept" | "reject",
            expectedOfferEpoch?: number,
          ) => {
            auditId: string;
            requestId: string;
            actionName: string;
            driverId: string;
            offerEpoch: number;
          } | null;
        }
      ).getDriverActionAudit?.(taskId, driverId, "accept", offerEpoch) ?? null;
    const actionReceipt = this.resolveForwardedActionReceipt(
      "driver_accept_forwarded_order",
      taskId,
      driverId,
      result,
      identity,
      resolvedRequestId,
      wasBroadcasted,
      canonicalAcceptRequestId,
      {
        boundAudit: boundAcceptAudit,
        ...(offerEpoch !== undefined ? { offerEpoch } : {}),
      },
    );
    return toApiSuccessEnvelope(
      {
        ...result,
        taskView: enrichedTaskView,
        ...(actionReceipt ? { actionReceipt } : {}),
      },
      resolvedRequestId,
    );
  }

  @Post("driver/forwarded-orders/:taskId/reject")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async rejectForwardedOrder(
    @Param("taskId") taskId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Body() command: DriverForwardedOrderRejectCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    const driverId = this.resolveDriverId(identity, command.driverId);
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const clientOfferEpoch = this.parseClientExpectedOfferEpoch(
      command?.expectedOfferEpoch,
    );
    const { wasBroadcasted, offerEpoch } =
      await this.assertDriverCanPerformForwardedAction(
        taskId,
        driverId,
        "reject",
        identity,
        clientOfferEpoch !== undefined
          ? { expectedOfferEpoch: clientOfferEpoch }
          : undefined,
      );
    const result =
      offerEpoch !== undefined
        ? await this.forwarderService.rejectForwardedOrder(
            taskId,
            driverId,
            command.reason,
            resolvedRequestId,
            offerEpoch,
          )
        : await this.forwarderService.rejectForwardedOrder(
            taskId,
            driverId,
            command.reason,
            resolvedRequestId,
          );
    const matchingSuppressions = await this.loadMatchingSuppressions(
      driverId,
      identity,
    );
    const enrichedTaskView = result.taskView
      ? this.enrichTaskView(
          result.taskView,
          driverId,
          matchingSuppressions,
          identity,
          result.taskView.orderDomain === "forwarded"
            ? await this.resolveDriverPlatformPresence(
                driverId,
                result.taskView.sourcePlatform,
              )
            : null,
        )
      : null;
    const boundRejectAudit =
      (
        this.forwarderService as unknown as {
          getDriverActionAudit?: (
            orderId: string,
            targetDriverId: string,
            action: "accept" | "reject",
            expectedOfferEpoch?: number,
          ) => {
            auditId: string;
            requestId: string;
            actionName: string;
            driverId: string;
            offerEpoch: number;
          } | null;
        }
      ).getDriverActionAudit?.(taskId, driverId, "reject", offerEpoch) ?? null;
    const actionReceipt =
      wasBroadcasted && result.outcome === "rejected"
        ? this.resolveForwardedActionReceipt(
            "driver_reject_forwarded_order",
            taskId,
            driverId,
            result,
            identity,
            resolvedRequestId,
            wasBroadcasted,
            undefined,
            {
              boundAudit: boundRejectAudit,
              ...(offerEpoch !== undefined ? { offerEpoch } : {}),
            },
          )
        : undefined;
    return toApiSuccessEnvelope(
      {
        ...result,
        taskView: enrichedTaskView,
        ...(actionReceipt ? { actionReceipt } : {}),
      },
      resolvedRequestId,
    );
  }

  @Post("forwarder/orders/:orderId/broadcast")
  async broadcastOrder(
    @Param("orderId") orderId: string,
    @Body() command: BroadcastForwardedOrderCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    const prepareSuppressions =
      this.regulatoryRegistryService?.prepareMatchingSuppressions?.();
    if (
      prepareSuppressions &&
      typeof (prepareSuppressions as PromiseLike<unknown>).then === "function"
    ) {
      await prepareSuppressions;
    }
    return toApiSuccessEnvelope(
      await this.forwarderService.broadcastOrder(orderId, command, requestId),
      requestId,
    );
  }

  @Post("forwarder/orders/:orderId/accept")
  async relayDriverAccept(
    @Param("orderId") orderId: string,
    @Body() command: RelayDriverAcceptCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    let offerEpoch: number | undefined;
    if (command?.driverId?.trim()) {
      ({ offerEpoch } = await this.assertDriverCanPerformForwardedAction(
        orderId,
        command.driverId.trim(),
        "accept",
        null,
        { allowViewNotFoundPassthrough: true },
      ));
    }
    return toApiSuccessEnvelope(
      offerEpoch !== undefined
        ? await this.forwarderService.relayDriverAccept(
            orderId,
            command,
            requestId,
            offerEpoch,
          )
        : await this.forwarderService.relayDriverAccept(
            orderId,
            command,
            requestId,
          ),
      requestId,
    );
  }

  @Post("forwarder/orders/:orderId/sync-failed")
  async reportSyncFailure(
    @Param("orderId") orderId: string,
    @Body()
    command: ForwarderDispatchCommandWithOfferEpoch<ReportForwarderSyncFailureCommand>,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.parseClientOptionalOfferEpoch(command?.expectedOfferEpoch);
    this.parseClientOptionalExpectedUpdatedAt(command?.expectedUpdatedAt);
    return toApiSuccessEnvelope(
      await this.forwarderService.reportSyncFailure(
        orderId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("forwarder/orders/:orderId/manual-fallback")
  async engageManualFallback(
    @Param("orderId") orderId: string,
    @Body()
    command: ForwarderDispatchCommandWithOfferEpoch<EngageForwarderManualFallbackCommand>,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.parseClientOptionalOfferEpoch(command?.expectedOfferEpoch);
    this.parseClientOptionalExpectedUpdatedAt(command?.expectedUpdatedAt);
    return toApiSuccessEnvelope(
      await this.forwarderService.engageManualFallback(
        orderId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("forwarder/orders/:orderId/reconciliation/complete")
  async completeReconciliation(
    @Param("orderId") orderId: string,
    @Body()
    command: ForwarderDispatchCommandWithOfferEpoch<CompleteForwarderReconciliationCommand>,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.parseClientOptionalOfferEpoch(command?.expectedOfferEpoch);
    this.parseClientOptionalExpectedUpdatedAt(command?.expectedUpdatedAt);
    this.parseClientOptionalExpectedReconciliationJobId(
      command?.expectedReconciliationJobId,
    );
    return toApiSuccessEnvelope(
      await this.forwarderService.completeReconciliation(
        orderId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("forwarder/orders/:orderId/sync-status")
  async syncNativeStatus(
    @Param("orderId") orderId: string,
    @Body()
    command: ForwarderDispatchCommandWithOfferEpoch<SyncForwardedOrderStatusCommand>,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.parseClientOptionalOfferEpoch(command?.expectedOfferEpoch);
    this.parseClientOptionalExpectedUpdatedAt(command?.expectedUpdatedAt);
    return toApiSuccessEnvelope(
      await this.forwarderService.syncNativeStatus(orderId, command, requestId),
      requestId,
    );
  }

  @Get("forwarder/adapters/health")
  listAdapterHealth(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: this.forwarderService.listAdapterHealth(),
      },
      requestId,
    );
  }

  @Get("forwarder/orders/sync-errors")
  async listSyncErrors(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: await this.forwarderService.listSyncErrorsForRead(),
      },
      requestId,
    );
  }

  @Get("forwarder/reconciliation-jobs")
  async listReconciliationJobs(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: await this.forwarderService.listReconciliationJobsForRead(),
      },
      requestId,
    );
  }

  @Get("forwarder/reconciliation-issues")
  async listReconciliationIssues(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: await this.forwarderService.listReconciliationIssuesForRead(),
      },
      requestId,
    );
  }
}
