import type {
  OwnedOrderRecord,
  VoiceAgentToolCall,
  VoiceIdentityGrant,
  VoiceOperationReceiptView,
  VoiceToolErrorCode,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { ApiRequestError } from "../../common/api-envelope";
import type {
  VoiceBookingQueryToolPort,
  VoiceVerifiedExecutionContext,
} from "./voice-customer-service-ports";

/**
 * VCS-QUERY-001: read-only query tools (`list_bookings`, `get_booking`,
 * `get_operation_status`). Never mutates an order, intent, proposal, or
 * receipt; every field returned here is sourced from an existing
 * authoritative read, not re-derived business logic.
 *
 * Dependency note (audit F04/F06, `VOICE-LLM-VERIFY-20261208`): the task
 * brief's "重用 getRideList/getRide/assertRideOwner" target
 * (`PassengerBookingService`) resolves bookings only through
 * `MultiTaxiService.requireMultiTaxiOrder`, which rejects any order whose
 * `runtimeProfileCode !== "multi_taxi_direct"`. Voice-booked orders carry
 * `runtimeProfileCode: "ordinary_taxi"` (`voice-booking-qualification.ts`),
 * so that service cannot back a generic voice-channel order lookup. Per
 * "缺方法交 BOOK owner", this is recorded as a limitation rather than wired
 * in incorrectly; `VoiceQueryOrderReader` instead wraps the same
 * `OwnedMobilityService.getOrderForRead` the prior (pre-QUERY) stub used.
 */

/**
 * Read-only authorization boundary (VCS-AUTH-001). Narrowed to what QUERY
 * needs so tests can stub it directly; production wiring passes the real
 * `VoiceBookingAuthorizationService` (it already implements both methods).
 */
export interface VoiceQueryAuthorizationReader {
  listAuthorizedOrderIds(
    voiceSessionId: string,
    resourceScopeId: string,
  ): Promise<string[]>;

  assertAuthorizedOrderAccess(
    voiceSessionId: string,
    resourceScopeId: string,
    orderId: string,
    grant?: VoiceIdentityGrant | null,
    nowMs?: number,
  ): Promise<{ orderId: string; grantedBy: "session" | "identity_grant" }>;
}

/** Read-only order aggregate boundary (VCS-ORDERCORE-001 / VCS-BOOK-001). */
export interface VoiceQueryOrderReader {
  getOrderForRead(orderId: string): Promise<OwnedOrderRecord>;
}

/** Read-only dispatch truth projection boundary (owned by this task). */
export interface VoiceQueryDispatchReader {
  projectDispatch(
    orderId: string,
    options?: { observedAt?: string },
  ): Promise<{ announcement: string }>;
}

/** Read-only operation/receipt boundary (VCS-STATE-001). */
export interface VoiceQueryOperationReader {
  findOperationByExecutionRef(
    voiceSessionId: string,
    operationRef: string,
  ): Promise<VoiceOperationReceiptView | null>;
}

export interface CreateVoiceBookingQueryToolPortOptions {
  authorization: VoiceQueryAuthorizationReader;
  orders?: VoiceQueryOrderReader;
  dispatch?: VoiceQueryDispatchReader;
  operations?: VoiceQueryOperationReader;
  now?: () => number;
}

interface BookingSnapshot {
  orderId: string;
  dataState: "confirmed" | "unknown";
  status: string;
  statusBucket: "active" | "completed" | "cancelled";
  requestedAt: string | null;
  requestedAtMs: number | null;
  pickupAddress: string | null;
  dropoffAddress: string | null;
  dispatchAnnouncement: string | null;
  orderVersion: number | null;
  fee:
    | { known: true; amountMinor: number; currency: string }
    | { known: false };
}

const RELATIVE_LABELS = ["最近一筆", "上一筆", "更早一筆"] as const;

function minimalAddress(
  payload:
    | {
        address: string;
        normalizedAddress?: string | null;
        maskedAddress?: string | null;
      }
    | null
    | undefined,
): string | null {
  if (!payload) return null;
  return payload.maskedAddress ?? payload.normalizedAddress ?? payload.address ?? null;
}

function statusBucketOf(status: string): "active" | "completed" | "cancelled" {
  if (status === "completed") return "completed";
  if (status === "cancelled") return "cancelled";
  return "active";
}

/** Only filters when the free-text hint unambiguously maps to a bucket; an
 * unrecognized hint never hides a legitimate booking. */
function classifyStatusHint(
  hint: string | undefined,
): "active" | "completed" | "cancelled" | null {
  if (!hint) return null;
  const normalized = hint.trim().toLowerCase();
  if (!normalized) return null;
  if (/complete|finish|完成|結束|done/i.test(normalized)) return "completed";
  if (/cancel|取消/i.test(normalized)) return "cancelled";
  if (/active|ongoing|進行|目前|現在|current/i.test(normalized)) return "active";
  return null;
}

function mapAuthorizationError(error: unknown): {
  code: VoiceToolErrorCode;
  message: string;
} {
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case "VOICE_GRANT_EXPIRED":
      case "VOICE_GRANT_REVOKED":
        return { code: "GRANT_EXPIRED", message: error.message };
      case "VOICE_RESOURCE_NOT_ACCESSIBLE":
      case "VOICE_ACTION_PAYLOAD_CONFLICT":
        return { code: "RESOURCE_NOT_ACCESSIBLE", message: error.message };
      case "VOICE_SESSION_NOT_OWNER":
      case "VOICE_SCOPE_DENIED":
        return { code: "OWNER_CHANGED", message: error.message };
      default:
        return { code: "RESOURCE_NOT_ACCESSIBLE", message: error.message };
    }
  }
  return {
    code: "RESOURCE_NOT_ACCESSIBLE",
    message: "Caller is not authorized to access this order.",
  };
}

export function createVoiceBookingQueryToolPort(
  options: CreateVoiceBookingQueryToolPortOptions,
): VoiceBookingQueryToolPort {
  const now = options.now ?? (() => Date.now());

  function ok(
    tool: VoiceAgentToolCall["name"],
    data: Record<string, unknown>,
    corr: string,
  ): VoiceToolExecutionResult {
    return { tool, outcome: "ok", data, correlation_ref: corr };
  }

  function rejected(
    tool: VoiceAgentToolCall["name"],
    errorCode: VoiceToolErrorCode,
    message: string,
    corr: string,
  ): VoiceToolExecutionResult {
    return {
      tool,
      outcome: "rejected",
      error_code: errorCode,
      error_message: message,
      data: {},
      correlation_ref: corr,
    };
  }

  async function buildBookingSnapshot(orderId: string): Promise<BookingSnapshot> {
    let order: OwnedOrderRecord | null = null;
    if (options.orders) {
      try {
        order = await options.orders.getOrderForRead(orderId);
      } catch {
        order = null;
      }
    }

    let dispatchAnnouncement: string | null = null;
    if (options.dispatch) {
      try {
        const projected = await options.dispatch.projectDispatch(orderId, {
          observedAt: new Date(now()).toISOString(),
        });
        dispatchAnnouncement = projected.announcement;
      } catch {
        dispatchAnnouncement = null;
      }
    }

    if (!order) {
      return {
        orderId,
        dataState: "unknown",
        status: "unknown",
        statusBucket: "active",
        requestedAt: null,
        requestedAtMs: null,
        pickupAddress: null,
        dropoffAddress: null,
        dispatchAnnouncement,
        orderVersion: null,
        fee: { known: false },
      };
    }

    const requestedAt =
      order.bookingQualification?.requestedAt ??
      order.reservationWindowStart ??
      order.createdAt ??
      null;
    const requestedAtMs = requestedAt ? Date.parse(requestedAt) : null;

    return {
      orderId,
      dataState: "confirmed",
      status: order.status,
      statusBucket: statusBucketOf(order.status),
      requestedAt,
      requestedAtMs: Number.isFinite(requestedAtMs) ? requestedAtMs : null,
      pickupAddress: minimalAddress(order.pickup),
      dropoffAddress: minimalAddress(order.dropoff),
      dispatchAnnouncement,
      orderVersion: order.aggregateVersion ?? 1,
      fee: order.quotedFare
        ? {
            known: true,
            amountMinor: order.quotedFare.amountMinor,
            currency: order.quotedFare.currency,
          }
        : { known: false },
    };
  }

  return {
    async listBookings(args, ctx: VoiceVerifiedExecutionContext) {
      const corr = ctx.trusted.executionRef;
      const { voiceSessionId, resourceScopeId } = ctx.trusted;

      let orderIds: string[];
      try {
        orderIds = await options.authorization.listAuthorizedOrderIds(
          voiceSessionId,
          resourceScopeId,
        );
      } catch (error) {
        const mapped = mapAuthorizationError(error);
        return rejected("list_bookings", mapped.code, mapped.message, corr);
      }

      if (orderIds.length === 0) {
        return {
          tool: "list_bookings",
          outcome: "needs_identity",
          error_code: "IDENTITY_REQUIRED",
          error_message:
            "No bookings are bound to this call yet; complete identity verification to look up historical bookings.",
          data: { bookings: [] },
          suggested_next_actions: ["begin_identity_verification"],
          correlation_ref: corr,
        };
      }

      const snapshots = await Promise.all(orderIds.map(buildBookingSnapshot));
      const fromMs = args.from ? Date.parse(args.from) : null;
      const toMs = args.to ? Date.parse(args.to) : null;
      const wantedBucket = classifyStatusHint(args.status);

      const filtered = snapshots
        .filter((s) => {
          if (
            fromMs !== null &&
            Number.isFinite(fromMs) &&
            s.requestedAtMs !== null &&
            s.requestedAtMs < fromMs
          ) {
            return false;
          }
          if (
            toMs !== null &&
            Number.isFinite(toMs) &&
            s.requestedAtMs !== null &&
            s.requestedAtMs > toMs
          ) {
            return false;
          }
          if (wantedBucket && s.dataState === "confirmed" && s.statusBucket !== wantedBucket) {
            return false;
          }
          return true;
        })
        .sort((a, b) => (b.requestedAtMs ?? 0) - (a.requestedAtMs ?? 0));

      const bookings = filtered.map((snapshot, index) => ({
        booking_ref: snapshot.orderId,
        recency_rank: index + 1,
        relative_label: RELATIVE_LABELS[index] ?? `第 ${index + 1} 筆（較早）`,
        data_state: snapshot.dataState,
        status: snapshot.status,
        dispatch_announcement: snapshot.dispatchAnnouncement,
        pickup_address: snapshot.pickupAddress,
        dropoff_address: snapshot.dropoffAddress,
        requested_at: snapshot.requestedAt,
      }));

      return ok("list_bookings", { bookings }, corr);
    },

    async getBooking(args, ctx: VoiceVerifiedExecutionContext) {
      const corr = ctx.trusted.executionRef;
      const { voiceSessionId, resourceScopeId } = ctx.trusted;
      const bookingRef = args.booking_ref;

      try {
        await options.authorization.assertAuthorizedOrderAccess(
          voiceSessionId,
          resourceScopeId,
          bookingRef,
          ctx.grant,
          now(),
        );
      } catch (error) {
        const mapped = mapAuthorizationError(error);
        return rejected("get_booking", mapped.code, mapped.message, corr);
      }

      const snapshot = await buildBookingSnapshot(bookingRef);
      return ok(
        "get_booking",
        {
          booking_ref: snapshot.orderId,
          data_state: snapshot.dataState,
          status: snapshot.status,
          order_version: snapshot.orderVersion,
          dispatch_announcement: snapshot.dispatchAnnouncement,
          pickup_address: snapshot.pickupAddress,
          dropoff_address: snapshot.dropoffAddress,
          requested_at: snapshot.requestedAt,
          fee: snapshot.fee,
          data_as_of: new Date(now()).toISOString(),
        },
        corr,
      );
    },

    async getOperationStatus(args, ctx: VoiceVerifiedExecutionContext) {
      const corr = ctx.trusted.executionRef;
      const operationRef = args.operation_ref;

      if (!options.operations) {
        return rejected(
          "get_operation_status",
          "RESOURCE_NOT_ACCESSIBLE",
          "Operation status is unavailable in this environment.",
          corr,
        );
      }

      const receipt = await options.operations.findOperationByExecutionRef(
        ctx.trusted.voiceSessionId,
        operationRef,
      );
      if (!receipt) {
        return rejected(
          "get_operation_status",
          "RESOURCE_NOT_ACCESSIBLE",
          "Operation reference not found in this session.",
          corr,
        );
      }

      return ok(
        "get_operation_status",
        {
          operation_ref: receipt.operationRef,
          task_ref: receipt.taskRef,
          effect: receipt.effect,
          status: receipt.state,
          resource_type: receipt.resourceType,
          resource_ref: receipt.resourceRef,
          pending_reason: receipt.pendingReason ?? null,
          rejection_code: receipt.rejectionCode ?? null,
          receipt_version: receipt.receiptVersion,
          data_as_of: receipt.updatedAt,
        },
        corr,
      );
    },
  };
}
