import { afterEach, describe, expect, it, vi } from "vitest";

import { OpsDispatchEventsService } from "../../../apps/api/src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { TenantPartnerService } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import {
  createEnterpriseFareRepositoryStub,
  createEnterpriseGeoServiceStub,
} from "../enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture";

const DEMO_TENANT_ID = "tenant-demo-001";
const NO_ADMIN_TENANT_ID = "tenant-f05-no-admin-001";
const AUG_END_UTC = "2026-08-31T15:59:59.999Z"; // 2026-08-31T23:59:59.999+08:00 (2026-08)
const SEP_START_UTC = "2026-08-31T16:00:00.000Z"; // 2026-09-01T00:00:00.000+08:00 (2026-09)
const SIMULATED_NOW_UTC = "2026-08-28T08:00:00.000Z";
const EXPECTED_FARE_MINOR = 113_000;

function slot(at: string) {
  return {
    reservationWindowStart: at,
    reservationWindowEnd: new Date(Date.parse(at) + 60 * 60_000).toISOString(),
  };
}

function createHarness(
  tenantId: string,
  options?: {
    bookingCountLimit?: number;
    amountMinorLimit?: number;
    enforcementMode?: "hard_block" | "require_approval" | "warn_only";
  },
) {
  const auditNotificationService = new AuditNotificationService();
  const tenantPartnerService = new TenantPartnerService(
    auditNotificationService as never,
  );
  const regulatoryRegistryService = {
    prepareMatchingSuppressions: () => undefined,
    assertCurrentMatchingSuppressionClear: () => undefined,
    getEligibleCandidates: vi.fn(() => [
      {
        driverId: "driver-f05-001",
        vehicleId: "vehicle-f05-001",
        etaMinutes: 6,
        operatingArea: "taipei",
        serviceBuckets: ["business_dispatch"],
      },
    ]),
    getVehicleDispatchability: vi.fn(() => true),
    getDriverAvailability: vi.fn(() => true),
  };
  const callcenterService = {
    registerRecordingAttachmentListener: vi.fn(),
    registerRecordingStateChangeListener: vi.fn(),
    linkOrderToCallSession: vi.fn(),
  };
  const stubEmitter = { emit: () => {} } as never;
  const taskEventsService = new OwnedMobilityTaskEventsService(stubEmitter);
  const opsDispatchEventsService = new OpsDispatchEventsService(stubEmitter);
  const service = new OwnedMobilityService(
    regulatoryRegistryService as never,
    auditNotificationService as never,
    callcenterService as never,
    taskEventsService,
    opsDispatchEventsService,
    undefined,
    tenantPartnerService,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createEnterpriseGeoServiceStub(),
    createEnterpriseFareRepositoryStub(),
  );

  tenantPartnerService.registerOrderFeedProvider(() => service.listOrders());
  tenantPartnerService.upsertTenantQuotaPolicy(tenantId, {
    period: "monthly",
    limit: {
      bookingCountLimit: options?.bookingCountLimit ?? 1,
      amountMinorLimit: options?.amountMinorLimit ?? 1_000_000,
      currency: "TWD",
      enforcementMode: options?.enforcementMode ?? "require_approval",
    },
  });

  const actor = {
    actorType: "tenant_admin",
    actorId: `${tenantId}-admin`,
  } as never;

  const book = (at: string) =>
    service.createTenantBooking(
      {
        businessDispatchSubtype: "enterprise_dispatch",
        ...slot(at),
        pickup: { address: "Pickup" },
        dropoff: { address: "Dropoff" },
        passenger: { name: "Quota Test Rider", phone: "0912000000" },
      } as never,
      tenantId,
      actor,
    );

  const usage = (at: string) =>
    tenantPartnerService.getTenantQuotaSummary(tenantId, at).usage;

  return {
    service,
    tenantPartnerService,
    auditNotificationService,
    actor,
    book,
    usage,
  };
}

async function expectErrorCode(
  action: () => unknown,
  expectedCode: string,
  expectedStatus?: number,
) {
  let caught: any;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  expect(caught?.code).toBe(expectedCode);
  if (expectedStatus !== undefined) {
    expect(caught?.status).toBe(expectedStatus);
  }
  return caught;
}

describe("F05-TENANT-QUOTA-APPROVAL-20261226: tenant quota require_approval default approver path", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves Asia/Taipei calendar boundary, hard_block rejection, move, and single release on cancel", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, actor, book, usage } = createHarness(
      DEMO_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "hard_block",
      },
    );

    const augBooking = await book(AUG_END_UTC);
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, augBooking.bookingId)
        .approvalState,
    ).toBe("not_required");
    expect(usage(AUG_END_UTC).bookingCountRemaining).toBe(0);
    expect(usage(SEP_START_UTC).bookingCountRemaining).toBe(1);

    const sepBooking = await book(SEP_START_UTC);
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, sepBooking.bookingId)
        .approvalState,
    ).toBe("not_required");
    expect(usage(SEP_START_UTC).bookingCountRemaining).toBe(0);

    await expectErrorCode(
      () => book(SEP_START_UTC),
      "QUOTA_INSUFFICIENT_AT_COMMIT",
      409,
    );
    await expectErrorCode(
      () =>
        service.updateTenantBooking(
          DEMO_TENANT_ID,
          augBooking.bookingId,
          slot(SEP_START_UTC),
          actor,
        ),
      "QUOTA_INSUFFICIENT_AT_COMMIT",
      409,
    );
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, augBooking.bookingId)
        .reservationWindowStart,
    ).toBe(AUG_END_UTC);
    expect(usage(AUG_END_UTC).pendingReservedBookingCount).toBe(1);
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);

    await service.cancelTenantBooking(DEMO_TENANT_ID, sepBooking.bookingId, {
      reason: "release september",
    });
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(0);

    const moved = await service.updateTenantBooking(
      DEMO_TENANT_ID,
      augBooking.bookingId,
      slot(SEP_START_UTC),
      actor,
    );
    expect(moved.orderId).toBe(augBooking.orderId);
    expect(usage(AUG_END_UTC).pendingReservedBookingCount).toBe(0);
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);

    await service.cancelTenantBooking(DEMO_TENANT_ID, augBooking.bookingId, {
      reason: "release moved booking",
    });
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(0);
    expect(usage(SEP_START_UTC).pendingReservedAmountMinor).toBe(0);
    expect(
      tenantPartnerService
        .listTenantQuotaLedger(DEMO_TENANT_ID, {
          bookingId: augBooking.bookingId,
        })
        .filter(
          (entry) =>
            entry.periodKey === "2026-09" && entry.entryType === "release",
        ),
    ).toHaveLength(2);
  });

  it.each([false, true])(
    "handles create over quota with require_approval (explicit=%s), dispatch hold, rejection, and single release",
    async (explicit) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
      const { service, tenantPartnerService, book, usage } = createHarness(
        DEMO_TENANT_ID,
        {
          bookingCountLimit: 1,
          amountMinorLimit: 1_000_000,
          enforcementMode: "require_approval",
        },
      );

      const activeUsers = tenantPartnerService
        .listTenantUsers(DEMO_TENANT_ID)
        .filter((user) => user.status === "active");
      const activeAdmins = activeUsers.filter(
        (user) => user.roleCode === "tenant_admin",
      );
      const activeFinanceAdmins = activeUsers.filter(
        (user) => user.roleCode === "tenant_finance_admin",
      );
      expect(activeAdmins.length).toBeGreaterThanOrEqual(1);
      expect(activeFinanceAdmins.length).toBeGreaterThanOrEqual(1);

      const base = await book(SEP_START_UTC);
      expect(
        service.getTenantBooking(DEMO_TENANT_ID, base.bookingId).approvalState,
      ).toBe("not_required");
      expect(
        tenantPartnerService.listApprovalRequests(DEMO_TENANT_ID, {
          bookingId: base.bookingId,
        }),
      ).toHaveLength(0);

      if (explicit) {
        await tenantPartnerService.upsertApprovalRule(DEMO_TENANT_ID, {
          ruleName: "Review tenant booking",
          priority: 10,
          conditions: [
            { field: "booking.amount_minor", op: "gte", value: 1 },
          ],
          action: "require_approval",
          approvers: [{ kind: "tenant_finance_admin" }],
        });
      }

      const pending = await book(SEP_START_UTC);
      const bookingView = service.getTenantBooking(
        DEMO_TENANT_ID,
        pending.bookingId,
      );
      expect(bookingView.status).toBe("active");
      expect(bookingView.approvalState).toBe("pending");
      expect(bookingView.orderId).toBe(pending.orderId);

      const listedRequests = tenantPartnerService.listApprovalRequests(
        DEMO_TENANT_ID,
        { bookingId: pending.bookingId },
      );
      expect(listedRequests).toHaveLength(1);
      const req = tenantPartnerService.getApprovalRequest(
        DEMO_TENANT_ID,
        listedRequests[0]!.approvalRequestId,
      );
      expect(req.status).toBe("pending");
      expect(req.bookingId).toBe(pending.bookingId);
      expect(req.orderId).toBe(pending.orderId);
      expect(bookingView.approvalRequestIds).toContain(req.approvalRequestId);
      expect(req.approvalMode).toBe("any_of");
      expect(req.fallbackPolicy).toBe("escalate_to_tenant_admin");
      expect(Date.parse(req.timeoutAt) - Date.parse(req.createdAt)).toBe(
        24 * 60 * 60 * 1000,
      );

      if (explicit) {
        expect(req.approvers).toEqual([{ kind: "tenant_finance_admin" }]);
        expect(req.resolvedApproverUserIds).toEqual(
          activeFinanceAdmins.map((user) => user.userId),
        );
        expect(req.resolvedApproverUserIds).not.toContain(
          activeAdmins[0]!.userId,
        );
        expect(req.ruleIds).toHaveLength(1);
      } else {
        expect(req.approvers).toEqual([{ kind: "tenant_admin" }]);
        expect(req.resolvedApproverUserIds).toEqual(
          activeAdmins.map((user) => user.userId),
        );
        expect(req.ruleIds).toEqual([]);
      }

      const ledgerAfterCreate = tenantPartnerService.listTenantQuotaLedger(
        DEMO_TENANT_ID,
        { bookingId: pending.bookingId },
      );
      expect(
        ledgerAfterCreate.map((entry) => [
          entry.periodKey,
          entry.entryType,
          entry.dimension,
          entry.amount,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ["2026-09", "reserve", "booking_count", 1],
          ["2026-09", "reserve", "amount_minor", EXPECTED_FARE_MINOR],
        ]),
      );
      expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(2);

      await expectErrorCode(
        () => service.dispatchOrder(pending.orderId, { mode: "auto" }),
        "BOOKING_APPROVAL_PENDING",
        409,
      );

      await service.rejectTenantBookingApprovalRequest(
        DEMO_TENANT_ID,
        req.approvalRequestId,
        req.resolvedApproverUserIds[0]!,
        explicit ? "tenant_finance_admin" : "tenant_admin",
        { reasonCode: "budget_exceeded", reasonNote: "預算不足" },
      );

      const rejectedView = service.getTenantBooking(
        DEMO_TENANT_ID,
        pending.bookingId,
      );
      expect(rejectedView.status).toBe("cancelled");
      expect(rejectedView.approvalState).toBe("rejected");
      expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);

      const releaseEntriesAfterReject = tenantPartnerService
        .listTenantQuotaLedger(DEMO_TENANT_ID, { bookingId: pending.bookingId })
        .filter((entry) => entry.entryType === "release");
      expect(
        releaseEntriesAfterReject.filter(
          (entry) => entry.dimension === "booking_count",
        ),
      ).toHaveLength(1);
      expect(
        releaseEntriesAfterReject.filter(
          (entry) =>
            entry.dimension === "amount_minor" &&
            entry.amount === EXPECTED_FARE_MINOR,
        ),
      ).toHaveLength(1);

      // Re-rejecting and re-cancelling must fail and never release quota twice.
      await expect(
        service.rejectTenantBookingApprovalRequest(
          DEMO_TENANT_ID,
          req.approvalRequestId,
          req.resolvedApproverUserIds[0]!,
          explicit ? "tenant_finance_admin" : "tenant_admin",
          { reasonCode: "budget_exceeded", reasonNote: "重複拒絕" },
        ),
      ).rejects.toThrow();
      await expect(
        service.cancelTenantBooking(DEMO_TENANT_ID, pending.bookingId, {
          reason: "重複取消",
        }),
      ).rejects.toThrow();
      expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);
      const releaseEntriesAfterRetry = tenantPartnerService
        .listTenantQuotaLedger(DEMO_TENANT_ID, { bookingId: pending.bookingId })
        .filter((entry) => entry.entryType === "release");
      expect(releaseEntriesAfterRetry).toHaveLength(2);
    },
  );

  it("blocks unauthorized approval, allows tenant_admin approval, and proceeds to dispatch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, book, usage } = createHarness(
      DEMO_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "require_approval",
      },
    );

    const activeUsers = tenantPartnerService
      .listTenantUsers(DEMO_TENANT_ID)
      .filter((user) => user.status === "active");
    const adminUser = activeUsers.find(
      (user) => user.roleCode === "tenant_admin",
    )!;
    const financeUser = activeUsers.find(
      (user) => user.roleCode === "tenant_finance_admin",
    )!;

    await book(SEP_START_UTC);
    const pending = await book(SEP_START_UTC);
    const req = tenantPartnerService.listApprovalRequests(DEMO_TENANT_ID, {
      bookingId: pending.bookingId,
    })[0]!;
    expect(req.resolvedApproverUserIds).toEqual([adminUser.userId]);

    await expectErrorCode(
      () =>
        service.approveTenantBookingApprovalRequest(
          DEMO_TENANT_ID,
          req.approvalRequestId,
          financeUser.userId,
          "tenant_finance_admin",
          { reasonNote: "unauthorized approve attempt" },
        ),
      "APPROVAL_NOT_AUTHORIZED",
      403,
    );
    expect(
      tenantPartnerService.getApprovalRequest(
        DEMO_TENANT_ID,
        req.approvalRequestId,
      ).status,
    ).toBe("pending");

    await service.approveTenantBookingApprovalRequest(
      DEMO_TENANT_ID,
      req.approvalRequestId,
      adminUser.userId,
      "tenant_admin",
      { reasonNote: "approved quota overage" },
    );

    const approvedReq = tenantPartnerService.getApprovalRequest(
      DEMO_TENANT_ID,
      req.approvalRequestId,
    );
    expect(approvedReq.status).toBe("approved");
    const approvedBooking = service.getTenantBooking(
      DEMO_TENANT_ID,
      pending.bookingId,
    );
    expect(approvedBooking.approvalState).toBe("approved");
    expect(approvedBooking.approvalRequestIds).toEqual([]);
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(2);

    const dispatchJob = service.dispatchOrder(pending.orderId, {
      mode: "auto",
    }) as { dispatchJobId: string };
    expect(dispatchJob.dispatchJobId).toBeTruthy();
  });

  it("releases quota exactly once when a pending quota-only over-limit booking is cancelled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, book, usage } = createHarness(
      DEMO_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "require_approval",
      },
    );

    await book(SEP_START_UTC);
    const pending = await book(SEP_START_UTC);
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, pending.bookingId).approvalState,
    ).toBe("pending");
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(2);

    await service.cancelTenantBooking(DEMO_TENANT_ID, pending.bookingId, {
      reason: "cancel pending over-limit booking",
    });
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);
    const releases = tenantPartnerService
      .listTenantQuotaLedger(DEMO_TENANT_ID, { bookingId: pending.bookingId })
      .filter((entry) => entry.entryType === "release");
    expect(
      releases.filter((entry) => entry.dimension === "booking_count"),
    ).toHaveLength(1);
    expect(
      releases.filter((entry) => entry.dimension === "amount_minor"),
    ).toHaveLength(1);

    await expect(
      service.cancelTenantBooking(DEMO_TENANT_ID, pending.bookingId, {
        reason: "duplicate cancel",
      }),
    ).rejects.toThrow();
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);
    expect(
      tenantPartnerService
        .listTenantQuotaLedger(DEMO_TENANT_ID, { bookingId: pending.bookingId })
        .filter((entry) => entry.entryType === "release"),
    ).toHaveLength(2);
  });

  it("routes booking update crossing into full month through quota-only approval and allows dispatch after approval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, actor, book, usage } = createHarness(
      DEMO_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "require_approval",
      },
    );

    const bookingA = await book(AUG_END_UTC);
    await book(SEP_START_UTC);
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, bookingA.bookingId)
        .approvalState,
    ).toBe("not_required");

    const updated = await service.updateTenantBooking(
      DEMO_TENANT_ID,
      bookingA.bookingId,
      slot(SEP_START_UTC),
      actor,
    );
    expect(updated.bookingId).toBe(bookingA.bookingId);
    expect(updated.orderId).toBe(bookingA.orderId);
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, bookingA.bookingId)
        .approvalState,
    ).toBe("pending");
    expect(usage(AUG_END_UTC).bookingCountRemaining).toBe(1);
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(2);

    const requests = tenantPartnerService.listApprovalRequests(DEMO_TENANT_ID, {
      bookingId: bookingA.bookingId,
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.orderId).toBe(bookingA.orderId);
    expect(req.approvers).toEqual([{ kind: "tenant_admin" }]);
    expect(req.resolvedApproverUserIds).toEqual(["tenant-user-demo-001"]);

    await expectErrorCode(
      () => service.dispatchOrder(bookingA.orderId, { mode: "auto" }),
      "BOOKING_APPROVAL_PENDING",
      409,
    );

    await service.approveTenantBookingApprovalRequest(
      DEMO_TENANT_ID,
      req.approvalRequestId,
      req.resolvedApproverUserIds[0]!,
      "tenant_admin",
      { reasonNote: "approved rescheduled booking" },
    );

    expect(
      service.getTenantBooking(DEMO_TENANT_ID, bookingA.bookingId)
        .approvalState,
    ).toBe("approved");
    const dispatchJob = service.dispatchOrder(bookingA.orderId, {
      mode: "auto",
    }) as { dispatchJobId: string };
    expect(dispatchJob.dispatchJobId).toBeTruthy();
  });

  it("releases quota exactly once when a quota-only approval triggered by booking update is rejected", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, actor, book, usage } = createHarness(
      DEMO_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "require_approval",
      },
    );

    const bookingA = await book(AUG_END_UTC);
    await book(SEP_START_UTC);

    await service.updateTenantBooking(
      DEMO_TENANT_ID,
      bookingA.bookingId,
      slot(SEP_START_UTC),
      actor,
    );
    const req = tenantPartnerService.listApprovalRequests(DEMO_TENANT_ID, {
      bookingId: bookingA.bookingId,
    })[0]!;

    await service.rejectTenantBookingApprovalRequest(
      DEMO_TENANT_ID,
      req.approvalRequestId,
      req.resolvedApproverUserIds[0]!,
      "tenant_admin",
      { reasonCode: "budget_exceeded", reasonNote: "跨月超額拒絕" },
    );

    const rejectedView = service.getTenantBooking(
      DEMO_TENANT_ID,
      bookingA.bookingId,
    );
    expect(rejectedView.status).toBe("cancelled");
    expect(rejectedView.approvalState).toBe("rejected");
    expect(usage(AUG_END_UTC).pendingReservedBookingCount).toBe(0);
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);

    const ledgerA = tenantPartnerService.listTenantQuotaLedger(DEMO_TENANT_ID, {
      bookingId: bookingA.bookingId,
    });
    expect(
      ledgerA.filter(
        (entry) =>
          entry.periodKey === "2026-08" &&
          entry.entryType === "reserve" &&
          entry.dimension === "booking_count",
      ),
    ).toHaveLength(1);
    expect(
      ledgerA.filter(
        (entry) =>
          entry.periodKey === "2026-08" &&
          entry.entryType === "release" &&
          entry.dimension === "booking_count",
      ),
    ).toHaveLength(1);
    expect(
      ledgerA.filter(
        (entry) =>
          entry.periodKey === "2026-09" &&
          entry.entryType === "reserve" &&
          entry.dimension === "booking_count",
      ),
    ).toHaveLength(1);
    expect(
      ledgerA.filter(
        (entry) =>
          entry.periodKey === "2026-09" &&
          entry.entryType === "release" &&
          entry.dimension === "booking_count",
      ),
    ).toHaveLength(1);
  });

  it("preserves warn_only quota enforcement without creating approval requests or blocking dispatch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, book } = createHarness(
      DEMO_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "warn_only",
      },
    );

    const first = await book(SEP_START_UTC);
    const second = await book(SEP_START_UTC);
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, first.bookingId).approvalState,
    ).toBe("not_required");
    expect(
      service.getTenantBooking(DEMO_TENANT_ID, second.bookingId).approvalState,
    ).toBe("not_required");
    expect(tenantPartnerService.listApprovalRequests(DEMO_TENANT_ID)).toHaveLength(
      0,
    );
    const dispatchJob = service.dispatchOrder(second.orderId, {
      mode: "auto",
    }) as { dispatchJobId: string };
    expect(dispatchJob.dispatchJobId).toBeTruthy();
  });

  it("fails closed with APPROVAL_NO_RESOLVABLE_APPROVERS and leaves no residue when an explicit rule specifies an unresolvable role", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, book, usage } = createHarness(
      DEMO_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "require_approval",
      },
    );

    await book(SEP_START_UTC);
    await tenantPartnerService.upsertApprovalRule(DEMO_TENANT_ID, {
      ruleName: "Missing role rule",
      priority: 10,
      conditions: [{ field: "booking.amount_minor", op: "gte", value: 1 }],
      action: "require_approval",
      approvers: [{ kind: "tenant_role", roleCode: "tenant_missing_role" }],
    });

    await expectErrorCode(
      () => book(SEP_START_UTC),
      "APPROVAL_NO_RESOLVABLE_APPROVERS",
      409,
    );

    expect(service.listTenantBookings(DEMO_TENANT_ID).items).toHaveLength(1);
    expect(tenantPartnerService.listApprovalRequests(DEMO_TENANT_ID)).toHaveLength(
      0,
    );
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);
    expect(
      tenantPartnerService
        .listTenantQuotaLedger(DEMO_TENANT_ID)
        .filter((entry) => entry.entryType === "reserve"),
    ).toHaveLength(2);
  });

  it("fails closed with APPROVAL_NO_RESOLVABLE_APPROVERS and leaves no residue when quota-only approval has no active tenant_admin", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SIMULATED_NOW_UTC));
    const { service, tenantPartnerService, book, usage } = createHarness(
      NO_ADMIN_TENANT_ID,
      {
        bookingCountLimit: 1,
        amountMinorLimit: 1_000_000,
        enforcementMode: "require_approval",
      },
    );

    expect(
      tenantPartnerService
        .listTenantUsers(NO_ADMIN_TENANT_ID)
        .filter((user) => user.status === "active" && user.roleCode === "tenant_admin"),
    ).toHaveLength(0);

    await book(SEP_START_UTC);

    await expectErrorCode(
      () => book(SEP_START_UTC),
      "APPROVAL_NO_RESOLVABLE_APPROVERS",
      409,
    );

    expect(service.listTenantBookings(NO_ADMIN_TENANT_ID).items).toHaveLength(1);
    expect(
      tenantPartnerService.listApprovalRequests(NO_ADMIN_TENANT_ID),
    ).toHaveLength(0);
    expect(usage(SEP_START_UTC).pendingReservedBookingCount).toBe(1);
    expect(
      tenantPartnerService
        .listTenantQuotaLedger(NO_ADMIN_TENANT_ID)
        .filter((entry) => entry.entryType === "reserve"),
    ).toHaveLength(2);
  });
});
