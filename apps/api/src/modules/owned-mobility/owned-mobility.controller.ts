import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { SubmitReferralPassengerComplaintCommand } from "@drts/contracts";
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Res,
  Sse,
  StreamableFile,
  forwardRef,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { MessageEvent } from "@nestjs/common";
import type { Observable } from "rxjs";

import type {
  ActionReceipt,
  ApplyManualFareOverrideCommand,
  ApproveExceptionOverrideCommand,
  AssignDispatchCommand,
  CancelOwnedOrderCommand,
  CreateCallCenterOrderCommand,
  CreateOwnedOrderCommand,
  CreateTenantBookingCommand,
  DispatchOrderCommand,
  DriverAcceptTaskCommand,
  DriverArrivedPickupCommand,
  DriverCompleteTaskCommand,
  DriverDepartTaskCommand,
  DriverMatchingSuppression,
  DriverOpsInstruction,
  DriverRejectTaskCommand,
  DriverStartTaskCommand,
  DriverTaskRecord,
  OwnedOrderRecord,
  QueueCheckInCommand,
  QueueCheckOutCommand,
  ReassignDispatchCommand,
  RedispatchOrderCommand,
  RejectExceptionOverrideCommand,
  RequestExceptionOverrideCommand,
  ResolveExceptionHoldCommand,
  UpdateTenantBookingCommand,
  CancelReferralPassengerTripCommand,
  CreateReferralPassengerBookingCommand,
  AcknowledgeReferralFeesCommand,
  ReferralPassengerQuoteCommand,
  SubmitReferralPassengerRatingCommand,
  TenantBookingListQuery,
} from "@drts/contracts";

import { toActionReceipt } from "../../common/action-receipt";
import {
  ApiRequestError,
  toApiListData,
  toApiSuccessEnvelope,
} from "../../common/api-envelope";
import { deepToSnakeCase } from "../../common/snake-case.interceptor";
import { parseRecentDaysWindow } from "./recent-days-window";
import {
  CurrentIdentity,
  RequireRealms,
  RequireScopes,
  isDriverIdentityMatching,
  normalizeDriverId,
} from "../../common/auth";
import type { BootstrapRequestIdentity } from "../../common/auth";
import { IdempotencyService } from "../../common/idempotency";
import {
  BOOKING_INTAKE_RATE_LIMIT,
  DISPATCH_RATE_LIMIT,
  READ_HEAVY_RATE_LIMIT,
} from "../../common/throttling/rate-limit.constants";
import type { PassthroughResponseLike } from "../../common/idempotency-http";
import { applyIdempotentResponseHeaders } from "../../common/idempotency-http";
import { buildUiRefreshMetadata } from "../../common/ui-read-model";
import { AuditNotificationService } from "../audit-notification/audit-notification.service";
import {
  buildOwnedTaskRecordAvailableActions,
  deriveDriverOpsInstructions,
  hasApplicableActiveMatchingSuppression,
  hasDriverWriteScope,
  resolveAuditLogActorType,
} from "../incident/driver-ops-instruction";
import { PlatformPresenceService } from "../platform-presence/platform-presence.service";
import { RegulatoryRegistryService } from "../regulatory-registry/regulatory-registry.service";
import { TenantPartnerService } from "../tenant-partner/tenant-partner.service";
import { OwnedMobilityService } from "./owned-mobility.service";

export class DriverUpdateEtaCommand {
  etaMinutes!: number;
}

@Controller()
export class OwnedMobilityController {
  constructor(
    private readonly ownedMobilityService: OwnedMobilityService,
    private readonly idempotencyService: IdempotencyService,
    @Optional()
    private readonly tenantPartnerService?: TenantPartnerService,
    @Optional()
    private readonly auditNotificationService?: AuditNotificationService,
    @Optional()
    @Inject(forwardRef(() => PlatformPresenceService))
    private readonly platformPresenceService?: PlatformPresenceService,
    @Optional()
    private readonly regulatoryRegistryService?: RegulatoryRegistryService,
  ) {}

  private async resolveDriverOpsContext(
    driverId: string | undefined,
    ownedTasks: readonly DriverTaskRecord[],
    identity: BootstrapRequestIdentity | null,
  ): Promise<{
    matchingSuppressions: DriverMatchingSuppression[];
    opsInstructions: DriverOpsInstruction[];
  }> {
    if (!driverId) {
      return { matchingSuppressions: [], opsInstructions: [] };
    }
    const audience: "driver" | "ops" =
      identity?.realm === "driver" || identity?.actorType === "driver_user"
        ? "driver"
        : "ops";
    const isDriverWriter = hasDriverWriteScope(identity);
    await this.regulatoryRegistryService?.prepareMatchingSuppressions?.(
      driverId,
    );
    const registrySuppressions =
      this.regulatoryRegistryService?.getPublicMatchingSuppressions?.(
        driverId,
        audience,
      ) ?? [];
    const presenceSummary = this.platformPresenceService
      ? await (audience === "driver"
          ? this.platformPresenceService.summaryWithBindableCatalog(driverId, {
              canWrite: isDriverWriter,
            })
          : this.platformPresenceService.summaryForNonDriver(driverId))
      : null;

    const mergedById = new Map<string, DriverMatchingSuppression>();
    for (const item of registrySuppressions) {
      mergedById.set(item.suppressionId, item);
    }
    for (const item of presenceSummary?.matchingSuppressions ?? []) {
      if (!mergedById.has(item.suppressionId)) {
        mergedById.set(item.suppressionId, item);
      }
    }
    const matchingSuppressions = Array.from(mergedById.values());
    const opsInstructions = deriveDriverOpsInstructions({
      driverId,
      suppressions: matchingSuppressions,
      ...(presenceSummary?.presences
        ? { presences: presenceSummary.presences }
        : {}),
      ...(presenceSummary?.adapterStatuses
        ? { adapterStatuses: presenceSummary.adapterStatuses }
        : {}),
      ownedTasks: ownedTasks.filter((task) =>
        isDriverIdentityMatching(task.driverId, driverId),
      ),
      audience,
      isDriverWriter,
    });
    return { matchingSuppressions, opsInstructions };
  }

  private async decorateDriverTasksWithAvailableActions(
    items: DriverTaskRecord[],
    matchingSuppressions: readonly DriverMatchingSuppression[],
    identity: BootstrapRequestIdentity | null,
  ): Promise<DriverTaskRecord[]> {
    if (items.length === 0) {
      return items;
    }
    const orderIds = Array.from(
      new Set(items.map((task) => task.orderId).filter(Boolean)),
    );
    const ordersById = new Map<string, OwnedOrderRecord>();
    if (orderIds.length > 0) {
      if (typeof this.ownedMobilityService.listOrdersForRead === "function") {
        const orders = await this.ownedMobilityService
          .listOrdersForRead(orderIds)
          .catch(() => [] as OwnedOrderRecord[]);
        for (const order of orders) {
          ordersById.set(order.orderId, order);
        }
      } else if (
        typeof this.ownedMobilityService.getOrderForRead === "function"
      ) {
        await Promise.all(
          orderIds.map(async (orderId) => {
            const order = await this.ownedMobilityService
              .getOrderForRead(orderId)
              .catch(() => null);
            if (order) {
              ordersById.set(order.orderId, order);
            }
          }),
        );
      }
    }
    const isDriverWriter = hasDriverWriteScope(identity);
    return items.map((task) => {
      const order = ordersById.get(task.orderId) ?? null;
      const isSuppressed = hasApplicableActiveMatchingSuppression(
        matchingSuppressions,
        {
          platformCode: task.sourcePlatform ?? "drts",
          serviceBucket: order?.serviceBucket ?? null,
          failClosedOnUnknownScope: true,
        },
      );
      return {
        ...task,
        availableActions: buildOwnedTaskRecordAvailableActions(task, {
          isSuppressed,
          isDriverWriter,
        }),
      };
    });
  }

  private static readonly OWNED_TASK_AUDIT_ACTION_NAMES: Record<
    string,
    readonly string[]
  > = {
    driver_accept_task: ["accept_task", "driver_accept_task"],
    driver_reject_task: ["reject_task", "driver_reject_task"],
    driver_depart_task: [
      "depart_task",
      "depart_waypoint",
      "driver_depart_task",
    ],
    driver_arrived_pickup: [
      "arrive_pickup",
      "arrive_waypoint",
      "driver_arrived_pickup",
    ],
    driver_start_task: ["start_trip", "driver_start_task"],
    driver_complete_task: ["complete_trip", "driver_complete_task"],
    driver_complete_task_proof_pending: ["driver_complete_task_proof_pending"],
  };

  private resolveDriverActionReceipt(
    actionName: string,
    task: DriverTaskRecord,
    identity: BootstrapRequestIdentity | null,
    resolvedRequestId: string,
    message: string,
    status?: ActionReceipt["status"],
  ): ActionReceipt | undefined {
    if (!this.auditNotificationService) {
      return undefined;
    }
    const matchingActionNames = OwnedMobilityController
      .OWNED_TASK_AUDIT_ACTION_NAMES[actionName] ?? [actionName];
    const existing = this.auditNotificationService
      .getAuditLogsSnapshot?.()
      ?.find(
        (entry) =>
          entry.requestId === resolvedRequestId &&
          entry.resourceId === task.taskId &&
          matchingActionNames.includes(entry.actionName),
      );
    const actorType = resolveAuditLogActorType(identity?.actorType);
    const auditLog =
      existing ??
      this.auditNotificationService.recordAuditLog({
        actorId: identity?.actorId ?? task.driverId,
        actorType,
        tenantId: identity?.tenantId ?? null,
        moduleName: "owned_mobility",
        actionName,
        resourceType: "driver_task",
        resourceId: task.taskId,
        requestId: resolvedRequestId,
        newValuesSummary: {
          orderId: task.orderId,
          status: task.status,
        },
      });
    return {
      ...toActionReceipt({
        auditLog,
        actionId: resolvedRequestId,
        ...(status ? { status } : {}),
        message,
      }),
      requestId: auditLog.requestId,
      actorId: auditLog.actorId,
      actorType: auditLog.actorType,
      tenantId: auditLog.tenantId,
      actionName,
      createdAt: auditLog.createdAt,
    };
  }

  private resolveDriverTaskStreamDriverId(
    identity: BootstrapRequestIdentity | null,
    requestedDriverId?: string,
  ) {
    if (identity?.realm === "driver" || identity?.actorType === "driver_user") {
      const actorId = identity.actorId;
      if (!actorId) {
        throw new ApiRequestError(
          HttpStatus.UNAUTHORIZED,
          "DRIVER_IDENTITY_REQUIRED",
          "Driver identity actorId is required.",
        );
      }
      const normalized = requestedDriverId?.trim();
      if (normalized && !isDriverIdentityMatching(actorId, normalized)) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_IDENTITY_MISMATCH",
          "Driver identity may only stream its own task events.",
          { actorId, requestedDriverId: normalized },
        );
      }
      return normalizeDriverId(actorId)!;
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

  private async assertDriverTaskAccess(
    taskId: string,
    identity: BootstrapRequestIdentity | null,
    forAction = false,
  ) {
    if (forAction)
      await this.ownedMobilityService.prepareOrderAction({ taskId });
    const task = forAction
      ? this.ownedMobilityService.getDriverTask(taskId)
      : await this.ownedMobilityService.getDriverTaskForRead(taskId);
    if (identity?.realm === "driver" || identity?.actorType === "driver_user") {
      const actorId = identity.actorId;
      if (actorId && !isDriverIdentityMatching(actorId, task.driverId)) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_IDENTITY_MISMATCH",
          "Driver identity cannot access another driver's task.",
          { taskId, actorId, taskDriverId: task.driverId },
        );
      }
    }
    return task;
  }

  private assertNotForwardedMirrorTask(
    task: Pick<
      DriverTaskRecord,
      "taskId" | "orderId" | "driverId" | "sourcePlatform"
    >,
    action: string,
  ): void {
    const platform = task.sourcePlatform?.trim();
    if (platform && platform !== "drts") {
      throw new ApiRequestError(
        HttpStatus.FORBIDDEN,
        "ACTION_NOT_AUTHORIZED",
        "Forwarded mirror tasks cannot execute owned-dispatch driver actions.",
        {
          driverId: task.driverId,
          taskId: task.taskId,
          orderId: task.orderId,
          sourcePlatform: platform,
          action,
          disabledReasonCode: "FORWARDED_TASK_OWNED_ACTION_FORBIDDEN",
        },
      );
    }
  }

  private resolveOpsDispatchStreamActorId(
    identity: BootstrapRequestIdentity | null,
  ) {
    if (identity?.realm === "ops" && identity.actorId) {
      return identity.actorId;
    }

    throw new ApiRequestError(
      403,
      "OPS_IDENTITY_REQUIRED",
      "ops dispatch event stream requires an ops bootstrap identity.",
    );
  }

  // The generic "orders" route policy admits platform/ops/tenant realms
  // (and cancelOwnedOrder performs no tenant-ownership check), so a tenant
  // caller must be rejected here explicitly rather than relying on the
  // route-level allow-list alone.
  private assertOpsOrPlatformIdentity(
    identity: BootstrapRequestIdentity | null,
  ) {
    const realm = identity?.realm;
    if (realm === "ops" || realm === "platform" || realm === "system") {
      return;
    }
    throw new ApiRequestError(
      HttpStatus.FORBIDDEN,
      "ORDER_CANCEL_REALM_FORBIDDEN",
      "Only ops or platform identities may cancel an order through this route.",
      { realm: realm ?? null },
    );
  }

  private requireTenantId(tenantId?: string) {
    const normalizedTenantId = tenantId?.trim();
    if (!normalizedTenantId) {
      throw new ApiRequestError(
        400,
        "TENANT_ID_REQUIRED",
        "x-tenant-id header is required for tenant booking endpoints.",
      );
    }

    return normalizedTenantId;
  }

  private assertTenantAccessScope(
    targetTenantId: string,
    identity: BootstrapRequestIdentity | null | undefined,
  ) {
    if (!identity || !identity.actorId) {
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

  @Post("orders")
  async createOwnedOrder(
    @Body() command: CreateOwnedOrderCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
    @Headers("x-runtime-profile-code") runtimeProfileCode?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const order = await this.ownedMobilityService.createPassengerOrder(
      command,
      identity,
      requestId,
      runtimeProfileCode,
      idempotencyKey,
      { required: true },
    );
    return toApiSuccessEnvelope(
      {
        orderId: order.orderId,
        orderNo: order.orderNo,
        orderDomain: order.orderDomain,
        serviceBucket: order.serviceBucket,
        dispatchSemantics: order.dispatchSemantics,
        status: order.status,
        etaSnapshot: order.etaSnapshot,
      },
      requestId,
    );
  }

  /** `recentDays=N` returns open orders plus closed ones created in the last
   * N days; without it every order is returned, as before.
   *
   * The reply is written order by order: only its bytes and a few records are
   * in memory, where returning the list as an object kept every order as
   * record, clone, snake_case copy, string and bytes at once. All bytes are
   * ready before the first is sent, so a failed read is still an ordinary
   * error reply. */
  @Get("orders")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listOrders(
    @Headers("x-request-id") requestId?: string,
    @Query("recentDays") recentDays?: string,
    @Query("view") view?: string,
  ): Promise<StreamableFile> {
    const window = parseRecentDaysWindow(recentDays);
    const chunks = [Buffer.from('{"data":{"items":[')];
    for await (const order of this.ownedMobilityService.streamOrdersForRead(
      view === "dashboard" && window ? "open" : window,
    )) {
      const separator = chunks.length > 1 ? "," : "";
      chunks.push(
        Buffer.from(separator + JSON.stringify(deepToSnakeCase(order))),
      );
    }
    const { meta } = toApiSuccessEnvelope(null, requestId);
    chunks.push(
      Buffer.from(`]},"meta":${JSON.stringify(deepToSnakeCase(meta))}}`),
    );
    return new StreamableFile(Readable.from(chunks), {
      type: "application/json; charset=utf-8",
      length: chunks.reduce((bytes, chunk) => bytes + chunk.length, 0),
    });
  }

  @Get("orders/:orderId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getOrder(
    @Param("orderId") orderId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getOrderForRead(orderId),
      requestId,
    );
  }

  @Get("orders/:orderId/dispatch-trace")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  listOrderDispatchTrace(
    @Param("orderId") orderId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      {
        items: this.ownedMobilityService.listDispatchTrace(orderId),
      },
      requestId,
    );
  }

  @Post("call-center/orders")
  async createCallCenterOrder(
    @Body() command: CreateCallCenterOrderCommand,
    @Res({ passthrough: true }) response: PassthroughResponseLike,
    @Headers("idempotency-key") idempotencyKey?: string,
    @Headers("x-request-id") requestId?: string,
    @Headers("x-runtime-profile-code") runtimeProfileCode?: string,
    @CurrentIdentity() identity?: BootstrapRequestIdentity | null,
  ) {
    const result = await this.idempotencyService.execute({
      scope: `crm:callcenter:session:${command.callId ?? ""}:order_create`,
      idempotencyKey,
      requestPath: "call-center/orders",
      payload: command,
      execute: async () => {
        const order = await this.ownedMobilityService.createCallCenterOrder(
          command,
          requestId,
          runtimeProfileCode,
          identity,
        );
        return {
          data: {
            orderId: order.orderId,
            orderSource: order.orderSource,
            callId: order.callId,
            recordingId: order.recordingId,
            status: order.status,
          },
          statusCode: HttpStatus.CREATED,
        };
      },
    });

    applyIdempotentResponseHeaders(response, result);
    return toApiSuccessEnvelope(result.data, requestId);
  }

  @Post("tenant/bookings/fare-preview")
  @Throttle(BOOKING_INTAKE_RATE_LIMIT)
  async previewTenantBookingFare(
    @Body() command: CreateTenantBookingCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId);
    this.assertTenantAccessScope(resolvedTenantId, identity);
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.previewTenantBookingFare(
        command,
        resolvedTenantId,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/bookings")
  @Throttle(BOOKING_INTAKE_RATE_LIMIT)
  async createTenantBooking(
    @Body() command: CreateTenantBookingCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @Headers("x-runtime-profile-code") runtimeProfileCode?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const result = await this.ownedMobilityService.createTenantBooking(
      command,
      this.requireTenantId(tenantId),
      identity,
      requestId,
      runtimeProfileCode,
      idempotencyKey,
      { required: true },
    );
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("partner/bookings")
  async createPartnerBooking(
    @Body() command: CreateTenantBookingCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @Headers("x-runtime-profile-code") runtimeProfileCode?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId);
    if (command.eligibilityVerificationId && this.tenantPartnerService) {
      await this.tenantPartnerService.hydratePartnerEligibilityVerification(
        command.eligibilityVerificationId,
        identity,
      );
    }
    const result = await this.ownedMobilityService.createTenantBooking(
      command,
      resolvedTenantId,
      identity,
      requestId,
      runtimeProfileCode,
      idempotencyKey,
      { required: true },
    );
    return toApiSuccessEnvelope(
      {
        ...result,
        booking: await this.ownedMobilityService.resolvePersistedTenantBooking(
          resolvedTenantId,
          result.bookingId,
          identity,
        ),
        order: await this.ownedMobilityService.resolvePersistedOrder(
          result.orderId,
          identity,
        ),
      },
      requestId,
    );
  }

  @Get("partner/bookings")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listPartnerBookings(
    @Query() query: TenantBookingListQuery,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.listPartnerBookings(query, identity),
      requestId,
    );
  }

  @Get("partner/bookings/:bookingId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getPartnerBooking(
    @Param("bookingId") bookingId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.resolvePersistedTenantBooking(
        this.requireTenantId(tenantId),
        bookingId,
        identity,
      ),
      requestId,
    );
  }

  @Post("partner/bookings/:bookingId/cancel")
  @RequireRealms("partner")
  @RequireScopes("partner:book")
  async cancelPartnerBooking(
    @Param("bookingId") bookingId: string,
    @Body() command: CancelOwnedOrderCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.cancelPartnerBooking(
        this.requireTenantId(tenantId),
        bookingId,
        command,
        identity,
        requestId,
        idempotencyKey,
      ),
      requestId,
    );
  }

  @Get("partner/orders/:orderId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getPartnerOrder(
    @Param("orderId") orderId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.resolvePartnerOrderView(
        orderId,
        identity,
      ),
      requestId,
    );
  }

  @Get("partner/orders/:orderId/receipt")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getPartnerOrderReceipt(
    @Param("orderId") orderId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getPartnerOrderReceipt(orderId, identity),
      requestId,
    );
  }

  @Get("partner/referral/passenger/fees")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  @RequireRealms("partner")
  @RequireScopes("partner:book")
  async getReferralFees(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getReferralFeeStatus(identity),
    );
  }

  @Post("partner/referral/passenger/fees")
  @RequireRealms("partner")
  @RequireScopes("partner:book")
  async recordReferralFeeAcknowledgement(
    @Body() command: AcknowledgeReferralFeesCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.acknowledgeReferralFees(
        command,
        identity,
      ),
    );
  }

  @Post("partner/referral/passenger/quote")
  @RequireRealms("partner")
  @RequireScopes("partner:book")
  // Estimate calculation with an expiring owned evidence snapshot. Repeated
  // calculations may create distinct snapshots; this is not booking or payment.
  async estimateReferralPassengerFare(
    @Body() command: ReferralPassengerQuoteCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.quoteReferralPassengerFare(
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("partner/referral/passenger/bookings")
  async createReferralPassengerBooking(
    @Body() command: CreateReferralPassengerBookingCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
    @Headers("x-runtime-profile-code") runtimeProfileCode?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    const result =
      await this.ownedMobilityService.createReferralPassengerBooking(
        command,
        identity,
        requestId,
        runtimeProfileCode,
        idempotencyKey,
      );
    return toApiSuccessEnvelope(result, requestId);
  }

  @Get("partner/referral/passenger/active")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getReferralPassengerActiveTrip(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getReferralPassengerActiveTrip(identity),
      requestId,
    );
  }

  @Get("partner/referral/passenger/history")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listReferralPassengerHistory(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.listReferralPassengerHistory(identity),
      requestId,
    );
  }

  @Get("partner/referral/passenger/orders/:orderId/receipt")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getReferralPassengerReceipt(
    @Param("orderId") orderId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getReferralPassengerReceipt(
        orderId,
        identity,
      ),
      requestId,
    );
  }

  @Get("partner/referral/passenger/orders/:orderId/receipt/pdf")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getReferralPassengerReceiptPdf(
    @Param("orderId") orderId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getReferralPassengerReceiptPdf(
        orderId,
        identity,
      ),
      requestId,
    );
  }

  @Get("partner/referral/passenger/orders/:orderId/receipt/download")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async downloadReferralPassengerReceipt(
    @Param("orderId") orderId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getReferralPassengerReceipt(
        orderId,
        identity,
      ),
      requestId,
    );
  }

  @Post("partner/referral/passenger/orders/:orderId/cancel")
  async cancelReferralPassengerTrip(
    @Param("orderId") orderId: string,
    @Body() command: CancelReferralPassengerTripCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const order = await this.ownedMobilityService.cancelReferralPassengerTrip(
      orderId,
      command,
      identity,
      requestId,
    );
    return toApiSuccessEnvelope(
      {
        orderId: order.orderId,
        status: order.status,
        cancelledAt: order.cancelledAt,
      },
      requestId,
    );
  }

  @Post("partner/referral/passenger/orders/:orderId/rating")
  async submitReferralPassengerRating(
    @Param("orderId") orderId: string,
    @Body() command: SubmitReferralPassengerRatingCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.submitReferralPassengerRating(
        orderId,
        command,
        identity,
      ),
      requestId,
    );
  }

  @Post("partner/referral/passenger/orders/:orderId/complaints")
  async submitReferralPassengerComplaint(
    @Param("orderId") orderId: string,
    @Body() command: SubmitReferralPassengerComplaintCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    if (idempotencyKey && idempotencyKey !== command?.idempotencyKey)
      throw new ApiRequestError(
        400,
        "VALIDATION_ERROR",
        "The complaint command key does not match its header.",
      );
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.submitReferralPassengerComplaint(
        orderId,
        command,
        identity,
      ),
      requestId,
    );
  }

  @Get("partner/referral/passenger/orders/:orderId/complaints")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listReferralPassengerComplaints(
    @Param("orderId") orderId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.listReferralPassengerComplaints(
        orderId,
        identity,
      ),
      requestId,
    );
  }

  @Get("partner/referral/passenger/orders/:orderId/complaints/:caseNo")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getReferralPassengerComplaint(
    @Param("orderId") orderId: string,
    @Param("caseNo") caseNo: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getReferralPassengerComplaint(
        orderId,
        caseNo,
        identity,
      ),
      requestId,
    );
  }

  @Get("tenant/bookings")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listTenantBookings(
    @Query() query: TenantBookingListQuery,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId);
    this.assertTenantAccessScope(resolvedTenantId, identity);
    const bookings = await this.ownedMobilityService.listTenantBookings(
      resolvedTenantId,
      {
        ...query,
        page: query?.page ?? 1,
        pageSize: query?.pageSize ?? 20,
      },
      identity,
    );
    return toApiSuccessEnvelope(
      {
        items: bookings.items,
        pagination: bookings.pagination,
        pageInfo: bookings.pagination,
      },
      requestId,
    );
  }

  @Get("tenant/bookings/:bookingId")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getTenantBooking(
    @Param("bookingId") bookingId: string,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    await this.ownedMobilityService.resolvePersistedTenantBooking(
      this.requireTenantId(tenantId),
      bookingId,
    );
    return toApiSuccessEnvelope(
      this.ownedMobilityService.getTenantBooking(
        this.requireTenantId(tenantId),
        bookingId,
      ),
      requestId,
    );
  }

  @Get("tenant/bookings/:bookingId/receipt")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getTenantBookingReceipt(
    @Param("bookingId") bookingId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId);
    this.assertTenantAccessScope(resolvedTenantId, identity);
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getTenantBookingReceipt(
        resolvedTenantId,
        bookingId,
        identity,
      ),
      requestId,
    );
  }

  @Get("tenant/bookings/:bookingId/receipt/pdf")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getTenantBookingReceiptPdf(
    @Param("bookingId") bookingId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId);
    this.assertTenantAccessScope(resolvedTenantId, identity);
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getTenantBookingReceiptPdf(
        resolvedTenantId,
        bookingId,
        identity,
      ),
      requestId,
    );
  }

  @Get("tenant/bookings/:bookingId/driver-contact")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getTenantBookingDriverContact(
    @Param("bookingId") bookingId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const resolvedTenantId = this.requireTenantId(tenantId);
    this.assertTenantAccessScope(resolvedTenantId, identity);
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getTenantBookingDriverContact(
        resolvedTenantId,
        bookingId,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Put("tenant/bookings/:bookingId")
  async updateTenantBooking(
    @Param("bookingId") bookingId: string,
    @Body() command: UpdateTenantBookingCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    const result = await this.ownedMobilityService.updateTenantBooking(
      this.requireTenantId(tenantId),
      bookingId,
      command,
      identity,
      requestId,
    );
    return toApiSuccessEnvelope(result, requestId);
  }

  @Post("orders/:orderId/manual-fare-override")
  applyManualFareOverride(
    @Param("orderId") orderId: string,
    @Body() command: ApplyManualFareOverrideCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.ownedMobilityService.applyManualFareOverride(
        orderId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("tenant/bookings/:bookingId/cancel")
  async cancelTenantBooking(
    @Param("bookingId") bookingId: string,
    @Body() command: CancelOwnedOrderCommand,
    @Headers("x-tenant-id") tenantId?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.cancelTenantBooking(
        this.requireTenantId(tenantId),
        bookingId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("passenger/orders/:orderId/cancel")
  async cancelOwnedOrder(
    @Param("orderId") orderId: string,
    @Body() command: CancelOwnedOrderCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.cancelOwnedOrder(
        orderId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/cancel")
  async cancelOrder(
    @Param("orderId") orderId: string,
    @Body() command: CancelOwnedOrderCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    this.assertOpsOrPlatformIdentity(identity);
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.cancelOwnedOrder(
        orderId,
        command,
        requestId,
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/dispatch")
  @Throttle(DISPATCH_RATE_LIMIT)
  async dispatchOrder(
    @Param("orderId") orderId: string,
    @Body() command: DispatchOrderCommand,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    await this.ownedMobilityService.prepareOrderAction({ orderId });
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.dispatchOrder(
        orderId,
        command,
        requestId,
        idempotencyKey,
        { required: true },
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/redispatch")
  async redispatchOrder(
    @Param("orderId") orderId: string,
    @Body() command: RedispatchOrderCommand,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    await this.ownedMobilityService.prepareOrderAction({ orderId });
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.redispatchOrder(
        orderId,
        command,
        requestId,
        idempotencyKey,
        { required: true },
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/resolve-exception-hold")
  async resolveExceptionHold(
    @Param("orderId") orderId: string,
    @Body() command: ResolveExceptionHoldCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.resolveExceptionHold(
        orderId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/request-override")
  requestExceptionOverride(
    @Param("orderId") orderId: string,
    @Body() command: RequestExceptionOverrideCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.ownedMobilityService.requestExceptionOverride(
        orderId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/approve-override")
  async approveExceptionOverride(
    @Param("orderId") orderId: string,
    @Body() command: ApproveExceptionOverrideCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.approveExceptionOverride(
        orderId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/reject-override")
  rejectExceptionOverride(
    @Param("orderId") orderId: string,
    @Body() command: RejectExceptionOverrideCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.ownedMobilityService.rejectExceptionOverride(
        orderId,
        command,
        identity,
        requestId,
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/dispatch-timeout")
  async handleDispatchTimeout(
    @Param("orderId") orderId: string,
    @Body()
    command: {
      timeoutReasonCode: "acceptance_timeout" | "matching_timeout";
      assignmentId?: string;
    },
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.handleDispatchTimeout(
        orderId,
        command.timeoutReasonCode,
        requestId,
        command.assignmentId
          ? { targetAssignmentId: command.assignmentId }
          : undefined,
      ),
      requestId,
    );
  }

  @Post("orders/:orderId/resolve-no-supply")
  resolveNoSupply(
    @Param("orderId") orderId: string,
    @Body()
    command: {
      resolution: "retry_dispatch" | "cancel_with_notification";
      operatorId?: string;
    },
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      this.ownedMobilityService.resolveNoSupplyOrder(
        orderId,
        command.resolution,
        command.operatorId ?? identity?.actorId ?? undefined,
        requestId,
      ),
      requestId,
    );
  }

  @Get("dispatch/tasks")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listDispatchJobs(
    @Headers("x-request-id") requestId?: string,
    @Query("recentDays") recentDays?: string,
    @Query("orderId") orderId?: string,
    @Query("view") view?: string,
  ) {
    return toApiSuccessEnvelope(
      {
        items: await this.ownedMobilityService.listDispatchJobsForRead(
          parseRecentDaysWindow(recentDays),
          orderId,
          view === "dashboard" ? view : undefined,
        ),
      },
      requestId,
    );
  }

  @Get("dispatch/tasks/:dispatchJobId/candidates")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listDispatchCandidates(
    @Param("dispatchJobId") dispatchJobId: string,
    @Query("includeIneligible") includeIneligible?: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    await this.ownedMobilityService.prepareOrderAction({ dispatchJobId });
    return toApiSuccessEnvelope(
      {
        items: await this.ownedMobilityService.listDispatchCandidates(
          dispatchJobId,
          includeIneligible === "true",
        ),
      },
      requestId,
    );
  }

  @Post("dispatch/assign")
  async assignDispatch(
    @Body() command: AssignDispatchCommand,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    await this.ownedMobilityService.prepareOrderAction({
      dispatchJobId: command.dispatchJobId,
    });
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.assignDispatch(
        command,
        requestId,
        idempotencyKey,
        { required: true },
      ),
      requestId,
    );
  }

  @Post("dispatch/reassign")
  async reassignDispatch(
    @Body() command: ReassignDispatchCommand,
    @Headers("x-request-id") requestId?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ) {
    await this.ownedMobilityService.prepareOrderAction({
      dispatchJobId: command.dispatchJobId,
    });
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.reassignDispatch(
        command,
        requestId,
        idempotencyKey,
        { required: true },
      ),
      requestId,
    );
  }

  @Get("dispatch/queue")
  @RequireRealms("ops")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listQueueEntries(@Headers("x-request-id") requestId?: string) {
    return toApiSuccessEnvelope(
      toApiListData(await this.ownedMobilityService.listQueueEntries()),
      requestId,
    );
  }

  @Get("dispatch/queue/:queueEntryId")
  @RequireRealms("ops")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getQueueEntry(
    @Param("queueEntryId") queueEntryId: string,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.getQueueEntry(queueEntryId),
      requestId,
    );
  }

  @Post("dispatch/queue/check-in")
  async queueCheckIn(
    @Body() command: QueueCheckInCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.queueCheckIn(command, requestId),
      requestId,
    );
  }

  @Post("dispatch/queue/check-out")
  async queueCheckOut(
    @Body() command: QueueCheckOutCommand,
    @Headers("x-request-id") requestId?: string,
  ) {
    return toApiSuccessEnvelope(
      await this.ownedMobilityService.queueCheckOut(command, requestId),
      requestId,
    );
  }

  @Get("driver/tasks")
  @RequireRealms("system", "ops", "driver")
  @RequireScopes("driver:read")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async listDriverTasks(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Query("driverId") requestedDriverId?: string,
    @Headers("x-request-id") requestId?: string,
    @Query("orderId") orderId?: string,
  ) {
    const refresh = buildUiRefreshMetadata({ staleAfterMs: 5_000 });
    if (identity?.realm === "driver" || identity?.actorType === "driver_user") {
      const actorId = identity.actorId;
      if (
        requestedDriverId &&
        actorId &&
        !isDriverIdentityMatching(actorId, requestedDriverId)
      ) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "DRIVER_IDENTITY_MISMATCH",
          "Driver identity may only view its own tasks.",
          { actorId, requestedDriverId },
        );
      }
      const driverId = normalizeDriverId(actorId) ?? requestedDriverId;
      const allTasks =
        await this.ownedMobilityService.listDriverTasksForRead(orderId);
      const items = driverId
        ? allTasks.filter((t) => isDriverIdentityMatching(t.driverId, driverId))
        : allTasks;
      const context = await this.resolveDriverOpsContext(
        driverId,
        items,
        identity,
      );
      const decoratedItems = await this.decorateDriverTasksWithAvailableActions(
        items,
        context.matchingSuppressions,
        identity,
      );
      return toApiSuccessEnvelope(
        {
          items: decoratedItems,
          refresh,
          ...(driverId
            ? {
                opsInstructions: context.opsInstructions,
                matchingSuppressions: context.matchingSuppressions,
              }
            : {}),
        },
        requestId,
      );
    }
    const items =
      await this.ownedMobilityService.listDriverTasksForRead(orderId);
    const normalizedDriverId = requestedDriverId?.trim();
    const context = normalizedDriverId
      ? await this.resolveDriverOpsContext(normalizedDriverId, items, identity)
      : null;
    const decoratedItems = await this.decorateDriverTasksWithAvailableActions(
      items,
      context?.matchingSuppressions ?? [],
      identity,
    );
    return toApiSuccessEnvelope(
      {
        items: decoratedItems,
        refresh,
        ...(context
          ? {
              opsInstructions: context.opsInstructions,
              matchingSuppressions: context.matchingSuppressions,
            }
          : {}),
      },
      requestId,
    );
  }

  @Sse("driver/task-events")
  @RequireRealms("system", "ops", "driver")
  @RequireScopes("driver:read")
  streamDriverTaskEvents(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
    @Query("driverId") requestedDriverId?: string,
  ): Observable<MessageEvent> {
    return this.ownedMobilityService.streamDriverTaskEvents(
      this.resolveDriverTaskStreamDriverId(identity, requestedDriverId),
    );
  }

  @Sse("ops/dispatch-events")
  streamOpsDispatchEvents(
    @CurrentIdentity() identity: BootstrapRequestIdentity | null,
  ): Observable<MessageEvent> {
    this.resolveOpsDispatchStreamActorId(identity);
    return this.ownedMobilityService.streamOpsDispatchEvents();
  }

  @Get("driver/tasks/:taskId")
  @RequireRealms("system", "ops", "driver")
  @RequireScopes("driver:read")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getDriverTask(
    @Param("taskId") taskId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const task = await this.assertDriverTaskAccess(taskId, identity);
    const context = await this.resolveDriverOpsContext(
      task.driverId,
      [task],
      identity,
    );
    const order =
      typeof this.ownedMobilityService.getOrderForRead === "function"
        ? await this.ownedMobilityService
            .getOrderForRead(task.orderId)
            .catch(() => null)
        : null;
    const isSuppressed = hasApplicableActiveMatchingSuppression(
      context.matchingSuppressions,
      {
        platformCode: task.sourcePlatform ?? "drts",
        serviceBucket: order?.serviceBucket ?? null,
        failClosedOnUnknownScope: true,
      },
    );
    const availableActions = buildOwnedTaskRecordAvailableActions(task, {
      isSuppressed,
      isDriverWriter: hasDriverWriteScope(identity),
    });
    return toApiSuccessEnvelope(
      {
        ...task,
        availableActions,
        opsInstructions: context.opsInstructions,
        matchingSuppressions: context.matchingSuppressions,
        refresh: buildUiRefreshMetadata({ staleAfterMs: 5_000 }),
      },
      requestId,
    );
  }

  @Get("driver/tasks/:taskId/order")
  @RequireRealms("system", "ops", "driver")
  @RequireScopes("driver:read")
  @Throttle(READ_HEAVY_RATE_LIMIT)
  async getDriverTaskOrder(
    @Param("taskId") taskId: string,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const task = await this.assertDriverTaskAccess(taskId, identity);
    const order = await this.ownedMobilityService.getOrderForRead(task.orderId);
    if (
      (identity?.realm === "driver" || identity?.actorType === "driver_user") &&
      order.referralPassengerLifecycle
    ) {
      // R04: a normal Driver must not link an individual rating to this
      // order's passenger. Keep original trip/contact/fee data unchanged.
      const lifecycle = { ...order.referralPassengerLifecycle };
      delete lifecycle.rating;
      return toApiSuccessEnvelope(
        { ...order, referralPassengerLifecycle: lifecycle },
        requestId,
      );
    }
    return toApiSuccessEnvelope(order, requestId);
  }

  @Post("driver/tasks/:taskId/accept")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async acceptDriverTask(
    @Param("taskId") taskId: string,
    @Body() command: DriverAcceptTaskCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const currentTask = await this.assertDriverTaskAccess(
      taskId,
      identity,
      true,
    );
    this.assertNotForwardedMirrorTask(currentTask, "accept");
    if (currentTask.status === "pending_acceptance") {
      const order =
        typeof this.ownedMobilityService.getOrderForRead === "function"
          ? await this.ownedMobilityService
              .getOrderForRead(currentTask.orderId)
              .catch(() => null)
          : null;
      const context = await this.resolveDriverOpsContext(
        currentTask.driverId,
        [currentTask],
        identity,
      );
      const isSuppressed = hasApplicableActiveMatchingSuppression(
        context.matchingSuppressions,
        {
          platformCode: currentTask.sourcePlatform ?? "drts",
          serviceBucket: order?.serviceBucket ?? null,
          failClosedOnUnknownScope: true,
        },
      );
      const availableActions = buildOwnedTaskRecordAvailableActions(
        currentTask,
        {
          isSuppressed,
          isDriverWriter: hasDriverWriteScope(identity),
        },
      );
      const acceptDescriptor = availableActions.find(
        (item) => item.action === "accept",
      );
      if (
        isSuppressed ||
        acceptDescriptor?.disabledReasonCode === "MATCHING_SUPPRESSED"
      ) {
        throw new ApiRequestError(
          HttpStatus.CONFLICT,
          "MATCHING_SUPPRESSED",
          "Driver has an active matching suppression and cannot accept this task.",
          {
            driverId: currentTask.driverId,
            taskId,
            disabledReasonCode:
              acceptDescriptor?.disabledReasonCode ?? "MATCHING_SUPPRESSED",
          },
        );
      }
      if (!acceptDescriptor || !acceptDescriptor.enabled) {
        throw new ApiRequestError(
          HttpStatus.FORBIDDEN,
          "ACTION_NOT_AUTHORIZED",
          "Accept action is currently disabled for this task.",
          {
            driverId: currentTask.driverId,
            taskId,
            action: "accept",
            disabledReasonCode:
              acceptDescriptor?.disabledReasonCode ?? "ACTION_DISABLED",
          },
        );
      }
    }
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const task = await this.ownedMobilityService.acceptDriverTask(
      taskId,
      command,
      resolvedRequestId,
    );
    const actionReceipt = this.resolveDriverActionReceipt(
      "driver_accept_task",
      task,
      identity,
      resolvedRequestId,
      `Task ${task.taskId} accepted.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...task, actionReceipt } : task,
      resolvedRequestId,
    );
  }

  @Post("driver/tasks/:taskId/reject")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async rejectDriverTask(
    @Param("taskId") taskId: string,
    @Body() command: DriverRejectTaskCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const currentTask = await this.assertDriverTaskAccess(
      taskId,
      identity,
      true,
    );
    this.assertNotForwardedMirrorTask(currentTask, "reject");
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const task = await this.ownedMobilityService.rejectDriverTask(
      taskId,
      command,
      resolvedRequestId,
    );
    const actionReceipt = this.resolveDriverActionReceipt(
      "driver_reject_task",
      task,
      identity,
      resolvedRequestId,
      `Task ${task.taskId} rejected.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...task, actionReceipt } : task,
      resolvedRequestId,
    );
  }

  @Post("driver/tasks/:taskId/depart")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async departDriverTask(
    @Param("taskId") taskId: string,
    @Body() command: DriverDepartTaskCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const currentTask = await this.assertDriverTaskAccess(
      taskId,
      identity,
      true,
    );
    this.assertNotForwardedMirrorTask(currentTask, "depart");
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const task = await this.ownedMobilityService.departDriverTask(
      taskId,
      command,
      resolvedRequestId,
    );
    const actionReceipt = this.resolveDriverActionReceipt(
      "driver_depart_task",
      task,
      identity,
      resolvedRequestId,
      `Task ${task.taskId} departed.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...task, actionReceipt } : task,
      resolvedRequestId,
    );
  }

  @Post("driver/tasks/:taskId/update-eta")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async updateDriverTaskEta(
    @Param("taskId") taskId: string,
    @Body() command: DriverUpdateEtaCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const currentTask = await this.assertDriverTaskAccess(
      taskId,
      identity,
      true,
    );
    this.assertNotForwardedMirrorTask(currentTask, "update_eta");
    const task = await this.ownedMobilityService.updateDriverTaskEta(
      taskId,
      command.etaMinutes,
      requestId,
    );
    return {
      status: "success",
      data: {
        taskId: task.taskId,
        status: task.status,
      },
    };
  }

  @Post("driver/tasks/:taskId/arrived_pickup")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async arrivePickup(
    @Param("taskId") taskId: string,
    @Body() command: DriverArrivedPickupCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const currentTask = await this.assertDriverTaskAccess(
      taskId,
      identity,
      true,
    );
    this.assertNotForwardedMirrorTask(currentTask, "arrived_pickup");
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const task = await this.ownedMobilityService.arrivedPickup(
      taskId,
      command,
      resolvedRequestId,
    );
    const actionReceipt = this.resolveDriverActionReceipt(
      "driver_arrived_pickup",
      task,
      identity,
      resolvedRequestId,
      `Task ${task.taskId} arrived at pickup.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...task, actionReceipt } : task,
      resolvedRequestId,
    );
  }

  @Post("driver/tasks/:taskId/start")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async startDriverTask(
    @Param("taskId") taskId: string,
    @Body() command: DriverStartTaskCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const currentTask = await this.assertDriverTaskAccess(
      taskId,
      identity,
      true,
    );
    this.assertNotForwardedMirrorTask(currentTask, "start");
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const task = await this.ownedMobilityService.startDriverTask(
      taskId,
      command,
      resolvedRequestId,
    );
    const actionReceipt = this.resolveDriverActionReceipt(
      "driver_start_task",
      task,
      identity,
      resolvedRequestId,
      `Task ${task.taskId} started.`,
    );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...task, actionReceipt } : task,
      resolvedRequestId,
    );
  }

  @Post("driver/tasks/:taskId/complete")
  @RequireRealms("system", "driver")
  @RequireScopes("driver:write")
  async completeDriverTask(
    @Param("taskId") taskId: string,
    @Body() command: DriverCompleteTaskCommand,
    @CurrentIdentity() identity: BootstrapRequestIdentity | null = null,
    @Headers("x-request-id") requestId?: string,
  ) {
    const currentTask = await this.assertDriverTaskAccess(
      taskId,
      identity,
      true,
    );
    this.assertNotForwardedMirrorTask(currentTask, "complete");
    const resolvedRequestId = requestId?.trim() || randomUUID();
    const completedTask = await this.ownedMobilityService.completeDriverTask(
      taskId,
      command,
      resolvedRequestId,
    );
    const actionReceipt =
      completedTask.status === "proof_pending"
        ? this.resolveDriverActionReceipt(
            "driver_complete_task_proof_pending",
            completedTask,
            identity,
            resolvedRequestId,
            `Task ${completedTask.taskId} awaiting completion proof.`,
            "accepted",
          )
        : this.resolveDriverActionReceipt(
            "driver_complete_task",
            completedTask,
            identity,
            resolvedRequestId,
            `Task ${completedTask.taskId} completed.`,
            "completed",
          );
    return toApiSuccessEnvelope(
      actionReceipt ? { ...completedTask, actionReceipt } : completedTask,
      resolvedRequestId,
    );
  }
}
