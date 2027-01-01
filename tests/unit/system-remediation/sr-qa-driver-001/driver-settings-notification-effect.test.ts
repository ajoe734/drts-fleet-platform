// SR-QA-DRIVER-001 -- C060 (個資、通知偏好與裝置自檢).
//
// `tests/unit/driver-settings.test.ts` already covers `DriverSettingsService`
// defaults, updates, cross-call persistence (write -> read-back within the
// same in-memory service instance, standing in for "重啟回讀" absent a real
// device/process restart in this VM), partial-field updates, and
// `listAll()`. This file does not re-derive that coverage. It also does not
// re-derive `DriverSettingsController`'s per-driver ownership checks
// (`isDriverIdentityMatching` on both `getSettings` and `updateSettings`,
// each returning `DRIVER_SETTINGS_NOT_FOUND` for a mismatched driver) --
// those are already exercised by `tests/security/iam-route-driver-negative.
// test.ts` and `tests/security/iam-driver-authz-enforcement.test.ts`.
//
// What was NOT covered anywhere as of this SHA is the other half of this
// capability's stated gap: "偏好真實影響通知" (the preference genuinely
// affects notifications). `grep -rn "notificationsEnabled" apps/api/src`
// (excluding tests) matches only inside `driver-settings.service.ts` itself
// -- no notification-sending code path in the repository (in particular
// `AuditNotificationService.recordNotification`, the exact call site
// `BillingSettlementService.generateDriverStatements` uses to notify a
// driver their statement is ready) reads this flag before recording/sending
// a notification. This file proves that directly: setting
// `notificationsEnabled: false` for a driver has zero effect on whether a
// notification addressed to that driver is actually recorded. This is a
// confirmed CURRENT-BEHAVIOUR finding, reported as a sourced follow-up task,
// not fixed in this verification-only task.
//
// 真機自檢 (real-device diagnostics self-check) is out of scope for this VM
// (see SR-LIVE-DRIVER-001).

import { describe, expect, it, vi } from "vitest";

import { AuditNotificationService } from "../../../../apps/api/src/modules/audit-notification/audit-notification.service";
import {
  DriverSettingsService,
  recordDriverTaskNotification,
} from "../../../../apps/api/src/modules/driver-settings/driver-settings.service";

describe("SR-QA-DRIVER-001 C060: notification preference genuinely affects delivery (remediated behaviour)", () => {
  it("suppresses notifications for a driver with notificationsEnabled=false", async () => {
    const auditService = new AuditNotificationService();
    const settingsService = new DriverSettingsService(auditService);

    const updated = await settingsService.updateSettings("drv-demo-notif-001", {
      notificationsEnabled: false,
    });
    expect(updated.notificationsEnabled).toBe(false);

    // Read-back through an independent surface, not just the write's own
    // return value.
    expect(settingsService.getSettings("drv-demo-notif-001")).toMatchObject({
      notificationsEnabled: false,
    });

    const beforeCount = auditService.listNotifications().length;

    // The exact call shape `BillingSettlementService.generateDriverStatements`
    // uses to notify a driver (channel "driver_task"), addressed to the same
    // driver who just opted out.
    const recorded = auditService.recordNotification({
      tenantId: null,
      channel: "driver_task",
      title: "Driver statement generated",
      message:
        "Statement DRV-202603-001 is ready for driver drv-demo-notif-001.",
      status: "unread",
    });

    expect(recorded.notificationId).toBeTruthy();
    // Notification is suppressed from the driver's notification feed:
    expect(auditService.listNotifications().length).toBe(beforeCount);
    expect(
      auditService
        .listNotifications()
        .some((n) => n.notificationId === recorded.notificationId),
    ).toBe(false);
  });

  it("delivers notifications when notificationsEnabled=true", async () => {
    const auditService = new AuditNotificationService();
    const settingsService = new DriverSettingsService(auditService);

    await settingsService.updateSettings("drv-demo-notif-002", {
      notificationsEnabled: true,
    });

    const beforeCount = auditService.listNotifications().length;
    const recorded = auditService.recordNotification({
      tenantId: null,
      channel: "driver_task",
      title: "Driver statement generated",
      message:
        "Statement DRV-202603-002 is ready for driver drv-demo-notif-002.",
      status: "unread",
    });

    expect(recorded.notificationId).toBeTruthy();
    expect(auditService.listNotifications().length).toBe(beforeCount + 1);
    expect(
      auditService
        .listNotifications()
        .some((n) => n.notificationId === recorded.notificationId),
    ).toBe(true);
  });

  it("uses today's stored choice for driver tasks and keeps sync audit delivery", async () => {
    const audit = new AuditNotificationService();
    const driverId = "driver-opt-in";
    const settings = new DriverSettingsService(audit);
    const input = {
      tenantId: null,
      channel: "driver_task" as const,
      status: "unread" as const,
      title: "Driver task assigned",
      message: "Test",
    };
    const count = () => audit.listNotifications().length;
    const initial = count();

    // No-DB default is enabled and synchronous
    expect(recordDriverTaskNotification(audit, driverId, input)).toBeUndefined();
    expect(count()).toBe(initial + 1);

    await settings.updateSettings(driverId, { notificationsEnabled: false });
    expect(recordDriverTaskNotification(audit, driverId, input)).toBeUndefined();
    expect(count()).toBe(initial + 1);

    const operations = audit.recordNotification({
      ...input,
      channel: "ops_notice",
    });
    expect(operations.notificationId).toBeTruthy();
    expect(count()).toBe(initial + 2);

    await settings.updateSettings(driverId, { notificationsEnabled: true });
    expect(recordDriverTaskNotification(audit, driverId, input)).toBeUndefined();
    expect(count()).toBe(initial + 3);

    // DB mode: warm peer whose cache still has old choice reads authoritative row
    const peer = new AuditNotificationService();
    let current = settings.getSettings(driverId);
    const oldChoice = { ...current };
    const reader = new DriverSettingsService(peer, {
      isEnabled: () => true,
      loadAll: async () => [oldChoice],
      readForDispatch: async (ids: string[]) => {
        expect(ids).toEqual([driverId]);
        return [current];
      },
    } as never);
    await reader.onModuleInit();
    const before = peer.listNotifications().length;
    current = { ...current, notificationsEnabled: false };
    await recordDriverTaskNotification(peer, driverId, input);
    expect(peer.listNotifications()).toHaveLength(before);
    current = { ...current, notificationsEnabled: true };
    await recordDriverTaskNotification(peer, driverId, input);
    expect(peer.listNotifications()).toHaveLength(before + 1);
  });

  it("reports DB read failure and does not deliver using a stale opt-in cache", async () => {
    const peer = new AuditNotificationService();
    const driverId = "driver-read-fail";
    const cachedOptIn = {
      driverId,
      language: "zh-TW",
      notificationsEnabled: true,
      autoAcceptEnabled: false,
      maxAcceptRadius: null,
      preferredAreas: [],
      updatedAt: "2026-12-27T00:00:00.000Z",
    };
    const reportPersistenceFailure = vi.fn();
    const reader = new DriverSettingsService(peer, {
      isEnabled: () => true,
      loadAll: async () => [cachedOptIn],
      readForDispatch: async () => {
        throw new Error("db read timeout");
      },
      reportPersistenceFailure,
    } as never);
    await reader.onModuleInit();
    const before = peer.listNotifications().length;

    await expect(
      recordDriverTaskNotification(peer, driverId, {
        tenantId: null,
        channel: "driver_task",
        status: "unread",
        title: "Driver task assigned",
        message: "Test",
      }),
    ).resolves.toBeUndefined();

    expect(peer.listNotifications()).toHaveLength(before);
    expect(reportPersistenceFailure).toHaveBeenCalledWith(
      expect.any(Error),
      "driver task notice",
    );
  });
});
