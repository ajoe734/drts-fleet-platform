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
  BroadcastForwardedOrderCommand,
  CompleteForwarderReconciliationCommand,
  DriverForwardedOrderAcceptCommand,
  DriverForwardedOrderRejectCommand,
  DriverMatchingSuppression,
  EngageForwarderManualFallbackCommand,
  ForwardedDriverActionResponse,
  IngestExternalOrderCommand,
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

@Controller()
export class ForwarderController {
  constructor(
    private readonly forwarderService: ForwarderService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    private readonly regulatoryRegistryService?: RegulatoryRegistryService,
  ) {}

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
    let order:
      | {
          platformCode?: string;
          payload?: Record<string, unknown>;
          authoritativeSnapshot?: Record<string, unknown>;
        }
      | null = null;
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
    const availableActions = buildTaskAvailableActions(view, {
      isSuppressed,
      isDriverWriter,
    });
    const enrichedView: UnifiedDriverTaskView = {
      ...view,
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
    if (!existing && !allowFallbackAudit) {
      return undefined;
    }
    const actorType = resolveAuditLogActorType(identity?.actorType);
    const fallbackActorId = identity?.actorId ?? driverId;
    const auditLog =
      existing ??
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

  private async assertDriverCanPerformForwardedAction(
    taskId: string,
    driverId: string,
    action: "accept" | "reject",
    identity: BootstrapRequestIdentity | null,
    options?: { allowViewNotFoundPassthrough?: boolean },
  ): Promise<{ wasBroadcasted: boolean; offerEpoch: number | undefined }> {
    const offerEpoch = this.getOrderOfferEpoch(taskId);
    const serviceReads = this.forwarderService as unknown as {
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
        return { wasBroadcasted: false, offerEpoch };
      }
      throw error;
    }

    if (currentView && currentView.localStatus !== "broadcasted") {
      return { wasBroadcasted: false, offerEpoch };
    }

    const matchingSuppressions = await this.loadMatchingSuppressions(
      driverId,
      identity,
    );

    const scopeTarget = this.resolveOrderSuppressionScope(taskId, currentView);
    const isSuppressed = hasApplicableActiveMatchingSuppression(
      matchingSuppressions,
      scopeTarget,
    );
    const isDriverWriter = this.hasDriverWriteScope(identity);
    const availableActions = buildTaskAvailableActions(
      currentView ?? {
        orderDomain: "forwarded",
        localStatus: "broadcasted",
        allowedActions: ["accept", "reject"],
        requiresManualFallback: false,
        requiresReauth: false,
        blockingReason: null,
      },
      { isSuppressed, isDriverWriter },
    );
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

    return { wasBroadcasted: true, offerEpoch };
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
  listForwardedOrders(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: this.forwarderService.listOrders(),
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
    const enrichedItems = items.map((item) =>
      this.enrichTaskView(item, driverId, matchingSuppressions, identity),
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
        refresh: buildUiRefreshMetadata({ staleAfterMs: 5_000 }),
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
    const enriched = this.enrichTaskView(
      view,
      driverId,
      matchingSuppressions,
      identity,
    );
    return toApiSuccessEnvelope(
      {
        ...enriched,
        matchingSuppressions,
        refresh: buildUiRefreshMetadata({ staleAfterMs: 5_000 }),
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
    const { wasBroadcasted, offerEpoch } =
      await this.assertDriverCanPerformForwardedAction(
        taskId,
        driverId,
        "accept",
        identity,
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
    const { wasBroadcasted, offerEpoch } =
      await this.assertDriverCanPerformForwardedAction(
        taskId,
        driverId,
        "reject",
        identity,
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
    @Body() command: ReportForwarderSyncFailureCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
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
    @Body() command: EngageForwarderManualFallbackCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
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
    @Body() command: CompleteForwarderReconciliationCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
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
    @Body() command: SyncForwardedOrderStatusCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.forwarderService.syncNativeStatus(
        orderId,
        command,
        requestId,
      ),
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
  listSyncErrors(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: this.forwarderService.listSyncErrors(),
      },
      requestId,
    );
  }

  @Get("forwarder/reconciliation-jobs")
  listReconciliationJobs(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: this.forwarderService.listReconciliationJobs(),
      },
      requestId,
    );
  }

  @Get("forwarder/reconciliation-issues")
  listReconciliationIssues(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      {
        items: this.forwarderService.listReconciliationIssues(),
      },
      requestId,
    );
  }
}
