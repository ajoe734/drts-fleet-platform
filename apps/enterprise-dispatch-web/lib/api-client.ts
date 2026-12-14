import {
  ApiClient,
  createTenantClient,
  type RequestOptions,
} from "@drts/api-client";
import type {
  AssignDispatchCommand,
  BookingRecord,
  MoneyAmount,
  ReferralPassengerReceiptPdfDocument,
  PassengerRideContactOption,
  CancelOwnedOrderCommand,
  CreateTenantBookingCommand,
  CrossAppResourceLink,
  DispatchOrderCommand,
  ReassignDispatchCommand,
  TenantBillingProfile,
  TenantBookingListQuery,
  TenantBookingsPageRecord,
  TenantDashboardSummary,
  TenantPassengerRecord,
  TenantQuotaSummary,
  TenantAddressRecord,
  TenantApprovalEvaluationInputSnapshot,
  TenantApprovalEvaluationResult,
  EvaluateTenantApprovalRuleCommand,
  TenantBookingQuotaImpactPreview,
  TenantBookingQuotaImpactQuery,
  TenantCostCenterQuotaSummary,
  TenantCostCenterRecord,
  TenantUserRoleRecord,
  UpdateTenantBookingCommand,
} from "@drts/contracts";
import {
  adaptBookingFixtureToCreateCommand,
  resolveDispatchEmbedDisposition,
  summarizeBookingGates,
  type EnterpriseDispatchBookingFixture,
} from "./dispatch-fixture-adapter";
import type { EnterpriseTenantSession } from "./enterprise-session.server";
import { getRuntimeApiBaseUrl } from "./runtime-config";
import type {
  EnterpriseBookingPolicyPreview,
  EnterpriseBookingPreviewRequest,
} from "./enterprise-booking-draft";
import { ENTERPRISE_DISPATCH_TENANT_API_GAP_MAP } from "./tenant-api-gap-map";

const DEFAULT_ACTOR_ID = "enterprise-dispatch-web";

// Tenant order snapshots store this reason verbatim for outcome readback.
export const ENTERPRISE_DISPATCH_CANCELLATION_REASON =
  "Cancelled from Enterprise Dispatch";

// SR-ENTERPRISE-SEARCH-001: the composable, testable search-query builder
// lives in ./enterprise-booking-search (no @drts/api-client dependency) so
// root Vitest can import it directly; re-exported here for callers that
// already import the tenant client from this module.
export * from "./enterprise-booking-search";

// SR-ENTERPRISE-DATA-001: same rationale — pure home/trip status logic lives
// in ./enterprise-trip-status so root Vitest can import it directly.
export * from "./enterprise-trip-status";

export type EnterpriseDispatchBookingSubmitResult = {
  orderId: string;
  bookingId: string;
  serviceBucket: "business_dispatch";
  businessDispatchSubtype: string;
  dispatchSemantics: "reservation";
  status: string;
};

export type EnterpriseBookingReceipt = {
  tenantId: string;
  bookingId: string;
  orderId: string;
  completedAt: string;
  actualFare: MoneyAmount;
};

export type TenantBookingDriverContactOption = PassengerRideContactOption & {
  bookingId: string;
  orderId: string;
  assignmentId: string;
};

export interface EnterpriseBookingDirectory {
  passengers: TenantPassengerRecord[];
  addresses: TenantAddressRecord[];
  costCenters: TenantCostCenterRecord[];
}

export type EnterpriseShellIdentityStatus =
  | "authenticated"
  | "unauthenticated"
  | "error";

export type EnterpriseShellQuotaStatus = "ready" | "unavailable" | "error";

export interface EnterpriseShellQuotaContext {
  status: EnterpriseShellQuotaStatus;
  usedRides: number | null;
  limitRides: number | null;
  periodKey: string | null;
  enforcementMode?: "warn_only" | "require_approval" | "hard_block" | null;
  costCenterWarningCount?: number | null;
  source: "tenant_quota" | "dashboard_summary" | "none";
}

export interface EnterpriseShellSessionContext {
  status: EnterpriseShellIdentityStatus;
  tenantId: string | null;
  tenantName: string | null;
  userName: string | null;
  userRole: string | null;
  userEmail?: string | null;
  actorId?: string | null;
  supportEmail?: string | null;
  quota: EnterpriseShellQuotaContext;
}

export class EnterpriseDispatchTenantClient {
  constructor(private readonly client: ApiClient) {}

  async createBooking(
    command: CreateTenantBookingCommand,
    options?: RequestOptions,
  ): Promise<EnterpriseDispatchBookingSubmitResult> {
    return this.client.createTenantBooking(
      command,
      options,
    ) as Promise<EnterpriseDispatchBookingSubmitResult>;
  }

  async createBookingFromFixture(
    fixture: EnterpriseDispatchBookingFixture,
  ): Promise<EnterpriseDispatchBookingSubmitResult> {
    return this.createBooking(adaptBookingFixtureToCreateCommand(fixture));
  }

  async getBookingDirectory(): Promise<EnterpriseBookingDirectory> {
    const [passengers, addresses, costCenters] = await Promise.all([
      this.client.listPassengers(),
      this.client.listAddresses(),
      this.client.listCostCenters({ activeOnly: true }),
    ]);
    return { passengers, addresses, costCenters };
  }

  async listCostCenters(): Promise<TenantCostCenterRecord[]> {
    return this.client.listCostCenters();
  }

  async getCostCenterQuota(
    code: string,
    options?: RequestOptions,
  ): Promise<TenantCostCenterQuotaSummary> {
    return this.client.get<TenantCostCenterQuotaSummary>(
      `/api/tenant/cost-centers/${encodeURIComponent(code)}/quota`,
      options,
    );
  }

  async getBookingPolicyPreview(
    { command, costCenterCode }: EnterpriseBookingPreviewRequest,
    {
      throwOnError = false,
      ...options
    }: RequestOptions & {
      throwOnError?: boolean;
    } = {},
  ): Promise<EnterpriseBookingPolicyPreview> {
    // S1 renders partial previews. S2 must handle an upstream refusal
    // before offering a booking action.
    function unavailable(error: unknown) {
      if (throwOnError) throw error;
      return null;
    }
    const [quota, quote] = await Promise.all([
      costCenterCode
        ? this.getCostCenterQuota(costCenterCode, options).catch(unavailable)
        : null,
      command
        ? this.client
            .post<{
              quotedFare: MoneyAmount;
              inputSnapshot: TenantApprovalEvaluationInputSnapshot;
            }>("/api/tenant/bookings/fare-preview", {
              ...options,
              body: command,
            })
            .catch(unavailable)
        : null,
    ]);
    const fare = quote?.quotedFare ?? null;
    const inputSnapshot = quote?.inputSnapshot;
    if (!fare || !inputSnapshot?.reservationWindowStart) {
      return { quota, fare, impact: null, decision: null };
    }

    const query: TenantBookingQuotaImpactQuery = {
      costCenterCode: inputSnapshot.costCenterCode,
      estimatedAmountMinor: fare.amountMinor,
      currency: fare.currency,
      reservationWindowStart: inputSnapshot.reservationWindowStart,
    };
    const impact = await this.client
      .post<TenantBookingQuotaImpactPreview>("/api/tenant/quotas/preview", {
        ...options,
        body: query,
      })
      .catch(unavailable);
    if (!impact) return { quota, fare, impact: null, decision: null };

    const evaluation: EvaluateTenantApprovalRuleCommand = {
      subject: {
        subjectType: "booking",
        bookingId: null,
        draftId: null,
        operation: "dry_run",
      },
      inputSnapshot,
      quotaImpacts: impact.impacts,
    };
    const approval = await this.client
      .post<TenantApprovalEvaluationResult>(
        "/api/tenant/approval-rules/evaluate",
        { ...options, body: evaluation },
      )
      .catch(unavailable);
    return {
      quota,
      fare,
      impact,
      decision: approval?.outcome?.decision ?? null,
    };
  }

  async getBooking(bookingId: string): Promise<BookingRecord> {
    return this.client.getTenantBooking(bookingId) as Promise<BookingRecord>;
  }

  async getOrder(orderId: string) {
    return this.client.getTenantOrder(orderId);
  }

  async getBookingReceipt(
    bookingId: string,
  ): Promise<EnterpriseBookingReceipt> {
    return this.client.get<EnterpriseBookingReceipt>(
      `/api/tenant/bookings/${encodeURIComponent(bookingId)}/receipt`,
    );
  }

  async getBookingReceiptPdf(
    bookingId: string,
  ): Promise<ReferralPassengerReceiptPdfDocument> {
    return this.client.get<ReferralPassengerReceiptPdfDocument>(
      `/api/tenant/bookings/${encodeURIComponent(bookingId)}/receipt/pdf`,
    );
  }

  async getDriverContact(
    bookingId: string,
  ): Promise<TenantBookingDriverContactOption> {
    return this.client.get<TenantBookingDriverContactOption>(
      `/api/tenant/bookings/${encodeURIComponent(bookingId)}/driver-contact`,
    );
  }

  async getDashboardSummary(): Promise<TenantDashboardSummary> {
    return this.client.getTenantDashboardSummary();
  }

  async getQuotaSummary(): Promise<TenantQuotaSummary> {
    return this.client.getTenantQuotaSummary();
  }

  async getBillingProfile(): Promise<TenantBillingProfile> {
    return this.client.getBillingProfile();
  }

  async listUsers(): Promise<TenantUserRoleRecord[]> {
    const response = await this.client.listTenantUsers();
    if (Array.isArray(response)) {
      return response;
    }
    return Array.isArray(response?.items) ? response.items : [];
  }

  async listBookings(): Promise<BookingRecord[]> {
    return this.client.listTenantBookings();
  }

  async queryBookings(
    query: TenantBookingListQuery,
    options?: RequestOptions,
  ): Promise<TenantBookingsPageRecord> {
    return this.client.queryTenantBookings(query, options);
  }

  async updateBooking(
    bookingId: string,
    command: UpdateTenantBookingCommand,
  ): Promise<BookingRecord> {
    return this.client.updateTenantBooking(
      bookingId,
      command,
    ) as Promise<BookingRecord>;
  }

  async cancelBooking(
    bookingId: string,
    command: CancelOwnedOrderCommand,
  ): Promise<BookingRecord> {
    return this.client.cancelTenantBooking(
      bookingId,
      command,
    ) as Promise<BookingRecord>;
  }

  async getBookingGateSnapshot(bookingId: string) {
    const booking = await this.getBooking(bookingId);
    return summarizeBookingGates(booking);
  }

  async dispatchOrder(
    orderId: string,
    command?: DispatchOrderCommand,
    options?: RequestOptions,
  ) {
    return this.client.dispatchOrder(orderId, command, options);
  }

  async redispatchOrder(
    orderId: string,
    reasonCode = "operator_redispatch",
    options?: {
      reasonNote?: string;
      operatorId?: string;
      escalationTarget?: "ops_supervisor" | "dispatch_manager" | null;
      expectedAssignmentVersion?: number | null;
      idempotencyKey?: string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    },
  ) {
    return this.client.redispatchOrder(orderId, reasonCode, options);
  }

  async assignDispatch(
    command: AssignDispatchCommand,
    options?: RequestOptions,
  ) {
    return this.client.assignDispatch(command, options);
  }

  async reassignDispatch(
    command: ReassignDispatchCommand,
    options?: RequestOptions,
  ) {
    return this.client.reassignDispatch(command, options);
  }

  getEmbedDisposition(link?: CrossAppResourceLink | null) {
    return resolveDispatchEmbedDisposition(link);
  }

  getGapMap() {
    return ENTERPRISE_DISPATCH_TENANT_API_GAP_MAP;
  }
}

export function createEnterpriseDispatchTenantClient(
  baseUrl: string,
  tenantId: string,
  actorId = DEFAULT_ACTOR_ID,
) {
  return new EnterpriseDispatchTenantClient(
    createTenantClient(baseUrl, tenantId, actorId),
  );
}

export function createEnterpriseDispatchSessionClient(
  session: EnterpriseTenantSession,
  baseUrl = getRuntimeApiBaseUrl(),
) {
  const trimmedTenantId = session.tenantId.trim();
  const trimmedToken = session.accessToken.trim();
  return new EnterpriseDispatchTenantClient(
    new ApiClient({
      baseUrl,
      defaultHeaders: {
        ...(session.upstreamHeaders ?? {}),
        ...(trimmedToken ? { Authorization: `Bearer ${trimmedToken}` } : {}),
        ...(trimmedTenantId ? { "x-tenant-id": trimmedTenantId } : {}),
      },
    }),
  );
}

export type EnterpriseDispatchSessionOptions = {
  accessToken?: string;
  upstreamHeaders?: Record<string, string>;
};

const clientCache = new Map<string, EnterpriseDispatchTenantClient>();

export function getEnterpriseDispatchTenantClient(
  tenantOrSession: string | EnterpriseTenantSession,
  sessionOptions?: EnterpriseDispatchSessionOptions,
) {
  const baseUrl = getRuntimeApiBaseUrl();
  if (typeof tenantOrSession !== "string") {
    return createEnterpriseDispatchSessionClient(tenantOrSession, baseUrl);
  }

  const trimmedTenantId = tenantOrSession.trim();
  const accessToken = sessionOptions?.accessToken?.trim();
  if (accessToken) {
    return createEnterpriseDispatchSessionClient(
      {
        tenantId: trimmedTenantId,
        accessToken,
        ...(sessionOptions?.upstreamHeaders
          ? { upstreamHeaders: sessionOptions.upstreamHeaders }
          : {}),
      },
      baseUrl,
    );
  }

  const cacheKey = `${baseUrl}::${trimmedTenantId}`;
  const cached = clientCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const client = new EnterpriseDispatchTenantClient(
    new ApiClient({
      baseUrl,
      defaultHeaders: trimmedTenantId ? { "x-tenant-id": trimmedTenantId } : {},
    }),
  );
  clientCache.set(cacheKey, client);
  return client;
}
