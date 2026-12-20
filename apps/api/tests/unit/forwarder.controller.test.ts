import "reflect-metadata";
import { EventEmitter } from "node:events";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { Module } from "@nestjs/common";
import {
  MODULE_METADATA,
  SELF_DECLARED_DEPS_METADATA,
} from "@nestjs/common/constants";
import { NestFactory } from "@nestjs/core";

import type {
  DriverMatchingSuppression,
  ForwardedOrderDriverActionAuditBinding,
  ForwardedOrderRecord,
} from "@drts/contracts";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { DriverProfileService } from "../../src/modules/driver-profile/driver-profile.service";
import { ForwarderController } from "../../src/modules/forwarder/forwarder.controller";
import { FORWARDER_ADAPTERS } from "../../src/modules/forwarder/forwarder-adapter.interface";
import { ForwarderModule } from "../../src/modules/forwarder/forwarder.module";
import { ForwarderRepository } from "../../src/modules/forwarder/forwarder.repository";
import { ForwarderService } from "../../src/modules/forwarder/forwarder.service";
import { GRAB_TAIWAN_PLATFORM_CODE } from "../../src/modules/forwarder/grab-taiwan.adapter";
import { SandboxAdapter } from "../../src/modules/forwarder/sandbox.adapter";
import { FORWARDER_SANDBOX_FIXTURES } from "../../src/modules/forwarder/sandbox.fixtures";
import { DriverLeaveRepository } from "../../src/modules/driver-leave/driver-leave.repository";
import { DriverLeaveService } from "../../src/modules/driver-leave/driver-leave.service";
import { PlatformPresenceController } from "../../src/modules/platform-presence/platform-presence.controller";
import { PlatformPresenceModule } from "../../src/modules/platform-presence/platform-presence.module";
import { PlatformPresenceRepository } from "../../src/modules/platform-presence/platform-presence.repository";
import {
  PLATFORM_PRESENCE_SELF_SERVICE_CONFIG,
  PlatformPresenceService,
} from "../../src/modules/platform-presence/platform-presence.service";
import { RegulatoryRegistryRepository } from "../../src/modules/regulatory-registry/regulatory-registry.repository";
import { RegulatoryRegistryService } from "../../src/modules/regulatory-registry/regulatory-registry.service";
import { VehicleEligibilityService } from "../../src/modules/vehicle-eligibility/vehicle-eligibility.service";

function driverIdentity(driverId: string): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "driver_user",
    actorId: driverId,
    realm: "driver",
    tenantId: null,
    roleFamilies: ["driver"],
    roles: ["driver"],
    scopes: [],
    requestId: null,
  };
}

function opsIdentity(): BootstrapRequestIdentity {
  return {
    authMode: "bootstrap_headers",
    actorType: "ops_user",
    actorId: "ops-user-001",
    realm: "ops",
    tenantId: null,
    roleFamilies: ["ops"],
    roles: ["ops"],
    scopes: [],
    requestId: null,
  };
}

function resolveEffectiveEpochInSqlStub(
  record: Record<string, unknown>,
): number {
  const persisted =
    typeof record.offerEpoch === "number" &&
    Number.isFinite(record.offerEpoch) &&
    record.offerEpoch > 0
      ? record.offerEpoch
      : 0;
  const audits = Array.isArray(record.driverActionAudits)
    ? (record.driverActionAudits as Array<{ offerEpoch?: unknown }>)
    : [];
  const maxAudit = audits.reduce(
    (max, entry) =>
      typeof entry?.offerEpoch === "number" && entry.offerEpoch > max
        ? entry.offerEpoch
        : max,
    0,
  );
  return Math.max(persisted, maxAudit, record.status !== "received" ? 1 : 0);
}

function handleForwardedOrderClaimAndReadbackQuery(
  sql: string,
  params: readonly unknown[] | undefined,
  store: {
    get: (mirrorOrderId: string) => Record<string, unknown> | undefined;
    set: (mirrorOrderId: string, record: Record<string, unknown>) => void;
    values: () => Iterable<Record<string, unknown>>;
  },
): { rows: unknown[]; rowCount: number } | null {
  if (
    sql.includes("UPDATE ops.phase1_forwarded_orders") &&
    sql.includes("'state', 'dispatched'")
  ) {
    const mirrorOrderId = String(params?.[0]);
    const instanceId = String(params?.[1]);
    const offerEpoch = Number(params?.[2]);
    const driverId = String(params?.[3]);
    const claimId = String(params?.[4]);
    const dispatchedAt = String(params?.[5]);
    const existing = store.get(mirrorOrderId);
    if (!existing) {
      return { rows: [], rowCount: 0 };
    }
    const orderEligible =
      existing.status === "broadcasted" &&
      resolveEffectiveEpochInSqlStub(existing) === offerEpoch &&
      Array.isArray(existing.candidateDriverIds) &&
      (existing.candidateDriverIds as string[]).includes(driverId);
    if (!orderEligible) {
      return { rows: [], rowCount: 0 };
    }
    const existingClaims = existing.acceptRelayClaims as
      | Record<
          string,
          {
            offerEpoch?: number;
            driverId?: string;
            instanceId?: string;
            claimId?: string;
            state?: string;
          }
        >
      | null
      | undefined;
    const existingClaim =
      existingClaims && typeof existingClaims === "object"
        ? existingClaims[driverId]
        : undefined;
    if (
      existingClaim &&
      typeof existingClaim === "object" &&
      existingClaim.instanceId === instanceId &&
      Number(existingClaim.offerEpoch) === offerEpoch &&
      existingClaim.driverId === driverId &&
      existingClaim.claimId === claimId &&
      (existingClaim.state ?? "claimed") !== "dispatched"
    ) {
      const updated = JSON.parse(JSON.stringify(existing)) as Record<
        string,
        unknown
      >;
      const nextClaims = {
        ...((updated.acceptRelayClaims as Record<
          string,
          Record<string, unknown>
        >) ?? {}),
      };
      nextClaims[driverId] = {
        ...(nextClaims[driverId] ?? {}),
        state: "dispatched",
        dispatchedAt,
      };
      updated.acceptRelayClaims = nextClaims;
      const prevMs =
        typeof existing.updatedAt === "string"
          ? Date.parse(existing.updatedAt)
          : Number.NaN;
      const dispMs = Date.parse(dispatchedAt);
      const nextMs = Math.max(
        Number.isFinite(prevMs) ? prevMs + 1 : 0,
        Number.isFinite(dispMs) ? dispMs : 0,
      );
      updated.updatedAt = new Date(nextMs).toISOString();
      store.set(mirrorOrderId, updated);
      return {
        rows: [{ record: JSON.parse(JSON.stringify(updated)) }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  }
  if (
    sql.includes("UPDATE ops.phase1_forwarded_orders") &&
    sql.includes("#- ARRAY['acceptRelayClaims'")
  ) {
    const mirrorOrderId = String(params?.[0]);
    const instanceId = String(params?.[1]);
    const offerEpoch = Number(params?.[2]);
    const driverId = String(params?.[3]);
    const claimId = String(params?.[4]);
    const existing = store.get(mirrorOrderId);
    const existingClaims = existing?.acceptRelayClaims as
      | Record<
          string,
          {
            offerEpoch?: number;
            driverId?: string;
            instanceId?: string;
            claimId?: string;
            state?: string;
          }
        >
      | null
      | undefined;
    const existingClaim =
      existingClaims && typeof existingClaims === "object"
        ? existingClaims[driverId]
        : undefined;
    if (
      existing &&
      existingClaim &&
      typeof existingClaim === "object" &&
      existingClaim.instanceId === instanceId &&
      Number(existingClaim.offerEpoch) === offerEpoch &&
      existingClaim.driverId === driverId &&
      existingClaim.claimId === claimId &&
      (existingClaim.state ?? "claimed") !== "dispatched"
    ) {
      const updated = JSON.parse(JSON.stringify(existing)) as Record<
        string,
        unknown
      >;
      const nextClaims = {
        ...((updated.acceptRelayClaims as Record<string, unknown>) ?? {}),
      };
      delete nextClaims[driverId];
      updated.acceptRelayClaims = nextClaims;
      if (
        updated.acceptRelayClaim &&
        typeof updated.acceptRelayClaim === "object" &&
        (updated.acceptRelayClaim as { claimId?: string }).claimId === claimId
      ) {
        delete updated.acceptRelayClaim;
      }
      store.set(mirrorOrderId, updated);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
  if (
    sql.includes("UPDATE ops.phase1_forwarded_orders") &&
    sql.includes("acceptRelayClaims")
  ) {
    const mirrorOrderId = String(params?.[0]);
    const claim = JSON.parse(String(params?.[1])) as Record<string, unknown>;
    const offerEpoch = Number(params?.[2]);
    const driverId = String(params?.[3]);
    const staleBefore = String(params?.[4]);
    const existing = store.get(mirrorOrderId);
    if (!existing) {
      return { rows: [], rowCount: 0 };
    }
    const orderEligible =
      existing.status === "broadcasted" &&
      resolveEffectiveEpochInSqlStub(existing) === offerEpoch &&
      Array.isArray(existing.candidateDriverIds) &&
      (existing.candidateDriverIds as string[]).includes(driverId);
    if (!orderEligible) {
      return { rows: [], rowCount: 0 };
    }
    const existingClaims = existing.acceptRelayClaims as
      | Record<
          string,
          {
            offerEpoch?: number;
            driverId?: string;
            claimedAt?: string;
            state?: string;
          }
        >
      | null
      | undefined;
    const mapClaim =
      existingClaims && typeof existingClaims === "object"
        ? existingClaims[driverId]
        : undefined;
    const mapClaimAvailable =
      !mapClaim ||
      typeof mapClaim !== "object" ||
      Number(mapClaim.offerEpoch) !== offerEpoch ||
      mapClaim.driverId !== driverId ||
      ((mapClaim.state ?? "claimed") !== "dispatched" &&
        (!mapClaim.claimedAt || mapClaim.claimedAt < staleBefore));
    const legacyClaim = existing.acceptRelayClaim as
      | {
          offerEpoch?: number;
          driverId?: string;
          claimedAt?: string;
          state?: string;
        }
      | null
      | undefined;
    const legacyClaimAvailable =
      !legacyClaim ||
      typeof legacyClaim !== "object" ||
      Number(legacyClaim.offerEpoch) !== offerEpoch ||
      legacyClaim.driverId !== driverId ||
      ((legacyClaim.state ?? "claimed") !== "dispatched" &&
        (!legacyClaim.claimedAt || legacyClaim.claimedAt < staleBefore));
    if (!mapClaimAvailable || !legacyClaimAvailable) {
      return { rows: [], rowCount: 0 };
    }
    const updated = JSON.parse(JSON.stringify(existing)) as Record<
      string,
      unknown
    >;
    const nextClaims =
      updated.acceptRelayClaims &&
      typeof updated.acceptRelayClaims === "object" &&
      !Array.isArray(updated.acceptRelayClaims)
        ? { ...(updated.acceptRelayClaims as Record<string, unknown>) }
        : {};
    nextClaims[driverId] = claim;
    updated.acceptRelayClaims = nextClaims;
    const prevMs =
      typeof existing.updatedAt === "string"
        ? Date.parse(existing.updatedAt)
        : Number.NaN;
    const claimedMs =
      typeof claim.claimedAt === "string"
        ? Date.parse(claim.claimedAt)
        : Number.NaN;
    const nextMs = Math.max(
      Number.isFinite(prevMs) ? prevMs + 1 : 0,
      Number.isFinite(claimedMs) ? claimedMs : 0,
    );
    updated.updatedAt = new Date(nextMs).toISOString();
    store.set(mirrorOrderId, updated);
    return { rows: [], rowCount: 1 };
  }
  if (
    sql.includes("FROM ops.phase1_forwarded_orders") &&
    sql.includes("WHERE mirror_order_id")
  ) {
    const found = store.get(String(params?.[0]));
    return found
      ? { rows: [{ record: JSON.parse(JSON.stringify(found)) }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
  if (
    sql.includes("FROM ops.phase1_forwarded_orders") &&
    sql.includes("WHERE platform_code")
  ) {
    const platformCode = String(params?.[0]);
    const externalOrderId = String(params?.[1]);
    let found: Record<string, unknown> | undefined;
    for (const rec of store.values()) {
      if (
        rec.platformCode === platformCode &&
        rec.externalOrderId === externalOrderId
      ) {
        found = rec;
        break;
      }
    }
    return found
      ? { rows: [{ record: JSON.parse(JSON.stringify(found)) }], rowCount: 1 }
      : { rows: [], rowCount: 0 };
  }
  if (sql.includes("FROM ops.phase1_forwarded_orders")) {
    const rows = [...store.values()].map((record) => ({
      record: JSON.parse(JSON.stringify(record)),
    }));
    return { rows, rowCount: rows.length };
  }
  return null;
}

describe("ForwarderController", () => {
  it("wraps Grab Taiwan webhook ingestion in the standard success envelope", async () => {
    const forwarderService = {
      ingestGrabTaiwanWebhook: vi.fn(async () => ({
        mirrorOrderId: "FWD-001",
        status: "received",
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.ingestGrabTaiwanWebhook(
      { orderId: "grab-order-001" },
      {
        "x-grab-signature": "stub-signature",
        "x-request-id": "req-grab-ctl-001",
      },
      "req-grab-ctl-001",
    );

    expect(forwarderService.ingestGrabTaiwanWebhook).toHaveBeenCalledWith(
      { orderId: "grab-order-001" },
      {
        "x-grab-signature": "stub-signature",
        "x-request-id": "req-grab-ctl-001",
      },
      "req-grab-ctl-001",
    );
    expect(response).toEqual({
      data: {
        mirrorOrderId: "FWD-001",
        status: "received",
      },
      meta: {
        requestId: "req-grab-ctl-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("scopes the unified driver task view list to the bootstrap driver identity", async () => {
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(() => [
        {
          taskId: "task-001",
          orderId: "task-001",
          orderDomain: "forwarded",
        },
      ]),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.listDriverTaskViews(
      driverIdentity("driver-001"),
      undefined,
      "req-driver-task-views-001",
    );

    expect(forwarderService.listDriverTaskViewsForRead).toHaveBeenCalledWith(
      "driver-001",
    );
    expect(response).toEqual({
      data: {
        items: [
          {
            taskId: "task-001",
            orderId: "task-001",
            orderDomain: "forwarded",
            availableActions: [],
            opsInstructions: [],
          },
        ],
        refresh: {
          generatedAt: expect.any(String),
          staleAfterMs: 15000,
          dataFreshness: "fresh",
          source: "live",
        },
        opsInstructions: [],
        matchingSuppressions: [],
      },
      meta: {
        requestId: "req-driver-task-views-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("falls back to the driverId query param when the caller is not a driver bootstrap identity", async () => {
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(() => []),
    };
    const controller = new ForwarderController(forwarderService as never);

    await controller.listDriverTaskViews(
      opsIdentity(),
      "driver-supervised-002",
      "req-ops-list-001",
    );

    expect(forwarderService.listDriverTaskViewsForRead).toHaveBeenCalledWith(
      "driver-supervised-002",
    );
  });

  it("rejects unauthenticated calls with no driverId query", async () => {
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(),
    };
    const controller = new ForwarderController(forwarderService as never);

    await expect(
      controller.listDriverTaskViews(null, undefined, "req-anon-001"),
    ).rejects.toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_ID_REQUIRED",
          }),
        }),
      }),
    );
    expect(forwarderService.listDriverTaskViewsForRead).not.toHaveBeenCalled();
  });

  it("scopes detail lookups to the bootstrap driver identity", async () => {
    const forwarderService = {
      getDriverTaskViewForRead: vi.fn(() => ({
        taskId: "FWD-detail-001",
        orderDomain: "forwarded",
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    await controller.getDriverTaskView(
      "FWD-detail-001",
      driverIdentity("driver-detail-001"),
      undefined,
      "req-driver-detail-001",
    );

    expect(forwarderService.getDriverTaskViewForRead).toHaveBeenCalledWith(
      "driver-detail-001",
      "FWD-detail-001",
    );
  });

  it("rejects detail lookups when no driver identity or query is supplied", async () => {
    const forwarderService = {
      getDriverTaskViewForRead: vi.fn(),
    };
    const controller = new ForwarderController(forwarderService as never);

    await expect(
      controller.getDriverTaskView(
        "FWD-detail-002",
        null,
        undefined,
        "req-anon-detail-001",
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          error: expect.objectContaining({
            code: "DRIVER_ID_REQUIRED",
          }),
        }),
      }),
    );
    expect(forwarderService.getDriverTaskViewForRead).not.toHaveBeenCalled();
  });

  it("wraps driver-safe forwarded accept responses and scopes them to the bootstrap driver identity", async () => {
    const forwarderService = {
      acceptForwardedOrder: vi.fn(async () => ({
        action: "accept",
        outcome: "accept_pending",
        driverMessage: "已送出接單，平台確認前請先不要出發。",
        taskView: {
          taskId: "FWD-accept-001",
          orderDomain: "forwarded",
          allowedActions: [],
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-accept-001",
          reconciliationJobId: null,
        },
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.acceptForwardedOrder(
      "FWD-accept-001",
      driverIdentity("driver-accept-001"),
      { driverId: "driver-spoofed-999" },
      "req-driver-accept-001",
    );

    expect(forwarderService.acceptForwardedOrder).toHaveBeenCalledWith(
      "FWD-accept-001",
      "driver-accept-001",
      "req-driver-accept-001",
    );
    expect(response).toEqual({
      data: {
        action: "accept",
        outcome: "accept_pending",
        driverMessage: "已送出接單，平台確認前請先不要出發。",
        taskView: {
          taskId: "FWD-accept-001",
          orderDomain: "forwarded",
          allowedActions: [],
          availableActions: [],
          opsInstructions: [],
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-accept-001",
          reconciliationJobId: null,
        },
      },
      meta: {
        requestId: "req-driver-accept-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("wraps driver-safe forwarded reject responses using the explicit driverId for non-driver callers", async () => {
    const forwarderService = {
      rejectForwardedOrder: vi.fn(() => ({
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-reject-001",
          reconciliationJobId: null,
        },
      })),
    };
    const controller = new ForwarderController(forwarderService as never);

    const response = await controller.rejectForwardedOrder(
      "FWD-reject-001",
      opsIdentity(),
      {
        driverId: "driver-reject-001",
        reason: "Too far away",
      },
      "req-driver-reject-001",
    );

    expect(forwarderService.rejectForwardedOrder).toHaveBeenCalledWith(
      "FWD-reject-001",
      "driver-reject-001",
      "Too far away",
      "req-driver-reject-001",
    );
    expect(response).toEqual({
      data: {
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-reject-001",
          reconciliationJobId: null,
        },
      },
      meta: {
        requestId: "req-driver-reject-001",
        timestamp: expect.any(String),
      },
    });
  });

  it("emits formal refresh, opsInstructions, matchingSuppressions, availableActions, and actionReceipt when registry and audit services are wired", async () => {
    const suppressionCreatedAt = new Date(
      Date.now() - 24 * 60 * 60 * 1000,
    ).toISOString();
    const suppressionExpiresAt = new Date(
      Date.now() + 24 * 60 * 60 * 1000,
    ).toISOString();
    const activeSuppression: DriverMatchingSuppression = {
      suppressionId: "incident:INC-FWD-001",
      driverId: "driver-suppressed-001",
      platformCode: null,
      serviceBucket: null,
      reason: "incident_hold",
      reasonMessage: "Active incident hold",
      status: "active",
      createdAt: suppressionCreatedAt,
      releasedAt: null,
      createdByActorId: "ops-01",
      expiresAt: suppressionExpiresAt,
      releaseAction: null,
      auditId: "aud-sup-001",
    };
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = {
      prepareMatchingSuppressions: vi.fn(async () => undefined),
      getPublicMatchingSuppressions: vi.fn(() => [activeSuppression]),
    };
    const forwarderService = {
      listDriverTaskViewsForRead: vi.fn(() => [
        {
          taskId: "FWD-sup-001",
          orderId: "FWD-sup-001",
          orderDomain: "forwarded",
          localStatus: "broadcasted",
          allowedActions: ["accept", "reject", "start", "complete"],
          requiresManualFallback: false,
          requiresReauth: false,
          blockingReason: null,
        },
      ]),
      acceptForwardedOrder: vi.fn(async () => ({
        action: "accept",
        outcome: "accept_pending",
        driverMessage: "已送出接單，平台確認前請先不要出發。",
        taskView: {
          taskId: "FWD-sup-001",
          orderDomain: "forwarded",
          localStatus: "broadcasted",
          allowedActions: ["accept", "reject"],
          requiresManualFallback: false,
          requiresReauth: false,
          blockingReason: null,
        },
        managementCorrelationIds: {
          mirrorOrderId: "FWD-sup-001",
          reconciliationJobId: null,
        },
      })),
      rejectForwardedOrder: vi.fn(() => ({
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-sup-001",
          reconciliationJobId: null,
        },
      })),
    };
    const controller = new ForwarderController(
      forwarderService as never,
      auditNotificationService,
      regulatoryRegistryService as never,
    );

    const listResponse = await controller.listDriverTaskViews(
      driverIdentity("driver-suppressed-001"),
      undefined,
      "req-sup-list-001",
    );

    expect(
      regulatoryRegistryService.prepareMatchingSuppressions,
    ).toHaveBeenCalledWith("driver-suppressed-001");
    expect(listResponse).toEqual({
      data: {
        items: [
          {
            taskId: "FWD-sup-001",
            orderId: "FWD-sup-001",
            orderDomain: "forwarded",
            localStatus: "broadcasted",
            allowedActions: ["accept", "reject", "start", "complete"],
            requiresManualFallback: false,
            requiresReauth: false,
            blockingReason: null,
            availableActions: [
              {
                action: "accept",
                enabled: false,
                riskLevel: "low",
                disabledReasonCode: "MATCHING_SUPPRESSED",
              },
              {
                action: "reject",
                enabled: true,
                riskLevel: "medium",
                requiresReason: false,
              },
            ],
            opsInstructions: [
              {
                instructionId: "inst:suppression:incident:INC-FWD-001",
                kind: "incident_hold",
                severity: "critical",
                title: "Incident matching hold active",
                message: "Active incident hold",
                driverId: "driver-suppressed-001",
                platformCode: null,
                effectiveAt: suppressionCreatedAt,
                expiresAt: suppressionExpiresAt,
                availableActions: [],
              },
            ],
          },
        ],
        refresh: {
          generatedAt: expect.any(String),
          staleAfterMs: 15000,
          dataFreshness: "fresh",
          source: "live",
        },
        opsInstructions: [
          {
            instructionId: "inst:suppression:incident:INC-FWD-001",
            kind: "incident_hold",
            severity: "critical",
            title: "Incident matching hold active",
            message: "Active incident hold",
            driverId: "driver-suppressed-001",
            platformCode: null,
            effectiveAt: suppressionCreatedAt,
            expiresAt: suppressionExpiresAt,
            availableActions: [],
          },
        ],
        matchingSuppressions: [activeSuppression],
      },
      meta: {
        requestId: "req-sup-list-001",
        timestamp: expect.any(String),
      },
    });

    await expect(
      controller.acceptForwardedOrder(
        "FWD-sup-001",
        driverIdentity("driver-suppressed-001"),
        {},
        "req-sup-accept-001",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(forwarderService.acceptForwardedOrder).not.toHaveBeenCalled();

    const rejectResponse = await controller.rejectForwardedOrder(
      "FWD-sup-001",
      driverIdentity("driver-suppressed-001"),
      { reason: "Blocked" },
      "req-sup-reject-001",
    );
    expect(rejectResponse).toEqual({
      data: {
        action: "reject",
        outcome: "rejected",
        driverMessage: "已婉拒這筆訂單。",
        taskView: null,
        managementCorrelationIds: {
          mirrorOrderId: "FWD-sup-001",
          reconciliationJobId: null,
        },
        actionReceipt: {
          actionId: "req-sup-reject-001",
          auditId: expect.any(String),
          status: "completed",
          resourceType: "forwarded_order",
          resourceId: "FWD-sup-001",
          message: "已婉拒這筆訂單。",
          requestId: "req-sup-reject-001",
          actorId: "driver-suppressed-001",
          actorType: "system",
          tenantId: null,
          actionName: "driver_reject_forwarded_order",
          createdAt: expect.any(String),
        },
      },
      meta: {
        requestId: "req-sup-reject-001",
        timestamp: expect.any(String),
      },
    });

    const recordedAuditIds = new Set(
      auditNotificationService.listAuditLogs().map((entry) => entry.auditId),
    );
    expect(
      recordedAuditIds.has(rejectResponse.data.actionReceipt!.auditId),
    ).toBe(true);
  });

  it("blocks suppressed acceptForwardedOrder & relayDriverAccept before adapter.accept with real ForwarderService + SandboxAdapter, preserves reject and completed readback, and never fakes reject receipt on confirmed orders", async () => {
    const driverId = "drv-demo-001";
    const futureExpiry = new Date(
      Date.now() + 24 * 60 * 60 * 1000,
    ).toISOString();
    let currentSuppressionRows: Array<Record<string, unknown>> = [];
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
        targetDriverId
          ? currentSuppressionRows.filter(
              (row) => row.driver_id === targetDriverId,
            )
          : currentSuppressionRows,
    };

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      FORWARDER_SANDBOX_FIXTURES.inboundOrder,
      "req-f2-ingest-1",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-f2-bcast-1",
    );

    const ingestedReject = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-reject`,
      },
      "req-f2-ingest-2",
    );
    await forwarderService.broadcastOrder(
      ingestedReject.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-f2-bcast-2",
    );

    // Driver becomes suppressed after broadcast
    currentSuppressionRows = [
      {
        source_incident_id: "INC-F2-001",
        driver_id: driverId,
        active: true,
        reason_code: "incident",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "INC-F2-001",
          driverId,
          active: true,
          reasonCode: "incident",
          expiresAt: futureExpiry,
          liftedAt: null,
          auditId: "11111111-1111-4111-8111-111111111111",
        },
      },
    ];

    const viewsEnvelope = await controller.listDriverTaskViews(
      driverIdentity(driverId),
      undefined,
      "req-f2-views-1",
    );
    const viewAccept = viewsEnvelope.data.items[0]?.availableActions?.find(
      (item) => item.action === "accept",
    );
    expect(viewAccept).toMatchObject({
      action: "accept",
      enabled: false,
      disabledReasonCode: "MATCHING_SUPPRESSED",
    });

    // Suppressed acceptForwardedOrder must fail BEFORE calling adapter.accept
    await expect(
      controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverId),
        {},
        "req-f2-suppressed-accept",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();

    // Suppressed relayDriverAccept must also fail BEFORE calling adapter.accept
    await expect(
      controller.relayDriverAccept(
        ingested.mirrorOrderId,
        { driverId },
        "req-f2-suppressed-relay",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();

    // Rejecting a broadcasted order remains allowed while suppressed
    const rejectedEnvelope = await controller.rejectForwardedOrder(
      ingestedReject.mirrorOrderId,
      driverIdentity(driverId),
      { reason: "Suppressed" },
      "req-f2-reject-allowed",
    );
    expect(rejectedEnvelope.data.outcome).toBe("rejected");
    expect(rejectedEnvelope.data.actionReceipt).toMatchObject({
      actionName: "driver_reject_forwarded_order",
      status: "completed",
    });

    // Lift suppression -> normal accept succeeds once -> sync confirmed_by_platform -> readback works, and rejectForwardedOrder on confirmed order NEVER emits a fake reject receipt/audit!
    currentSuppressionRows = [];
    const acceptedEnvelope = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-f2-accept-ok",
    );
    expect(acceptedEnvelope.data.outcome).toBe("accept_pending");
    expect(acceptedEnvelope.data.actionReceipt).toMatchObject({
      actionName: "driver_accept_forwarded_order",
      status: "accepted",
    });
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(1);

    await forwarderService.syncNativeStatus(ingested.mirrorOrderId, {
      nativeStatus: "confirmed_by_platform",
    });

    // Even if suppressed later, already-accepted order readback succeeds without calling adapter.accept again
    currentSuppressionRows = [
      {
        source_incident_id: "INC-F2-002",
        driver_id: driverId,
        active: true,
        reason_code: "incident",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:05:00.000Z",
        record: {},
      },
    ];
    const readbackAccept = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-f2-accept-readback",
    );
    expect(readbackAccept.data.outcome).toBe("confirmed_by_platform");
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(1);
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-f2-accept-readback"),
    ).toEqual([]);

    // Finding 3: rejectForwardedOrder after confirmed_by_platform must NOT emit completed reject receipt or audit log
    const confirmedRejectResponse = await controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      { reason: "Too late" },
      "req-f3-false-reject",
    );
    expect(confirmedRejectResponse.data.outcome).toBe("confirmed_by_platform");
    expect(confirmedRejectResponse.data.actionReceipt).toBeUndefined();
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-f3-false-reject"),
    ).toEqual([]);
  });

  it("blocks forwarded accept when matching suppression activates mid-read or on direct ForwarderService calls before adapter.accept (R7-A)", async () => {
    const driverId = "drv-demo-001";
    const futureExpiry = new Date(
      Date.now() + 24 * 60 * 60 * 1000,
    ).toISOString();
    let currentSuppressionRows: Array<Record<string, unknown>> = [];
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
        targetDriverId
          ? currentSuppressionRows.filter(
              (row) => row.driver_id === targetDriverId,
            )
          : currentSuppressionRows,
    };

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7a-mid`,
      },
      "req-r7a-fwd-ing",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r7a-fwd-bcast",
    );

    const suppressionRow = {
      source_incident_id: "INC-F2-001",
      driver_id: driverId,
      active: true,
      reason_code: "incident",
      expires_at: futureExpiry,
      lifted_at: null,
      updated_at: "2026-12-14T08:30:00.000Z",
      record: {
        sourceIncidentId: "INC-F2-001",
        driverId,
        active: true,
        reasonCode: "incident",
        expiresAt: futureExpiry,
        liftedAt: null,
        auditId: "11111111-1111-4111-8111-111111111111",
      },
    };

    // Suppression arrives right before getDriverTaskViewForRead returns
    const origGetViewForRead =
      forwarderService.getDriverTaskViewForRead.bind(forwarderService);
    vi.spyOn(
      forwarderService,
      "getDriverTaskViewForRead",
    ).mockImplementationOnce(async (targetDriverId, targetTaskId) => {
      const view = await origGetViewForRead(targetDriverId, targetTaskId);
      currentSuppressionRows = [suppressionRow];
      await regulatoryRegistryService.prepareMatchingSuppressions(driverId);
      return view;
    });

    await expect(
      controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverId),
        {},
        "req-r7a-fwd-ctrl-mid",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(0);
    expect(
      forwarderService.getDriverTaskView(driverId, ingested.mirrorOrderId)
        .localStatus,
    ).toBe("broadcasted");

    // Direct service entry points must also re-verify before adapter.accept
    await expect(
      forwarderService.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverId,
        "req-r7a-fwd-svc-accept",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    await expect(
      forwarderService.relayDriverAccept(
        ingested.mirrorOrderId,
        { driverId },
        "req-r7a-fwd-svc-relay",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(0);

    // Reject while suppressed remains allowed; lifted suppression restores normal accept
    currentSuppressionRows = [];
    const okResponse = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-r7a-fwd-ok",
    );
    expect(okResponse.data.outcome).toBe("accept_pending");
    expect(adapterAcceptSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks acceptForwardedOrder, relayDriverAccept, and rejectForwardedOrder before side effects when view descriptors are disabled (e.g. authStatus=reauth_required) (R2-B)", async () => {
    const driverId = "drv-demo-001";
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async () => [],
    };
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingestReauthBroadcastedOrder = async (suffix: string) => {
      const ingested = await forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-${suffix}`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            authStatus: "reauth_required",
          },
        },
        `req-r2b-ingest-${suffix}`,
      );
      await forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        `req-r2b-bcast-${suffix}`,
      );
      const taskView = await controller.getDriverTaskView(
        ingested.mirrorOrderId,
        driverIdentity(driverId),
        undefined,
        `req-r2b-view-${suffix}`,
      );
      expect(taskView.data.availableActions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "accept",
            enabled: false,
            disabledReasonCode: "PLATFORM_REAUTH_REQUIRED",
          }),
          expect.objectContaining({
            action: "reject",
            enabled: false,
            disabledReasonCode: "PLATFORM_REAUTH_REQUIRED",
          }),
        ]),
      );
      expect(taskView.data.requiresReauth).toBe(true);
      expect(taskView.data.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "reauth_required",
            driverId,
            platformCode: "forwarder_sandbox",
            taskId: ingested.mirrorOrderId,
          }),
        ]),
      );
      const taskViewsList = await controller.listDriverTaskViews(
        driverIdentity(driverId),
        undefined,
        `req-r3d-list-${suffix}`,
      );
      expect(taskViewsList.data.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "reauth_required",
            taskId: ingested.mirrorOrderId,
            platformCode: "forwarder_sandbox",
          }),
        ]),
      );
      const listedItem = taskViewsList.data.items.find(
        (item) => item.taskId === ingested.mirrorOrderId,
      );
      expect(listedItem?.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "reauth_required",
            taskId: ingested.mirrorOrderId,
            platformCode: "forwarder_sandbox",
          }),
        ]),
      );
      return ingested.mirrorOrderId;
    };

    const acceptOrderId = await ingestReauthBroadcastedOrder("r2b-accept");
    const relayOrderId = await ingestReauthBroadcastedOrder("r2b-relay");
    const rejectOrderId = await ingestReauthBroadcastedOrder("r2b-reject");

    // 1. acceptForwardedOrder rejected before adapter.accept
    await expect(
      controller.acceptForwardedOrder(
        acceptOrderId,
        driverIdentity(driverId),
        {},
        "req-r2b-try-accept",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();
    expect(forwarderService.getOrder(acceptOrderId).status).toBe("broadcasted");
    expect(forwarderService.getOrder(acceptOrderId).candidateDriverIds).toEqual(
      [driverId],
    );

    // 2. relayDriverAccept rejected before adapter.accept
    await expect(
      controller.relayDriverAccept(
        relayOrderId,
        { driverId },
        "req-r2b-try-relay",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(adapterAcceptSpy).not.toHaveBeenCalled();
    expect(forwarderService.getOrder(relayOrderId).status).toBe("broadcasted");

    // 3. rejectForwardedOrder rejected before removing candidate or emitting receipt/audit
    await expect(
      controller.rejectForwardedOrder(
        rejectOrderId,
        driverIdentity(driverId),
        { reason: "blocked by reauth" },
        "req-r2b-try-reject",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(forwarderService.getOrder(rejectOrderId).status).toBe("broadcasted");
    expect(forwarderService.getOrder(rejectOrderId).candidateDriverIds).toEqual(
      [driverId],
    );
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-r2b-try-reject"),
    ).toEqual([]);
  });

  it("allows same-ID forwarded order re-dispatch after rejectForwardedOrder via broadcastOrder (R3-C)", async () => {
    const driverId = "drv-demo-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r3c-redispatch`,
      },
      "req-r3c-ingest",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r3c-bcast-1",
    );
    const rejected = await controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      { reason: "busy" },
      "req-r3c-reject",
    );
    expect(rejected.data.outcome).toBe("rejected");

    await controller.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r3c-bcast-2",
    );
    const view = await controller.getDriverTaskView(
      ingested.mirrorOrderId,
      driverIdentity(driverId),
      undefined,
      "req-r3c-view-2",
    );
    expect(view.data.localStatus).toBe("broadcasted");
    expect(view.data.availableActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "accept", enabled: true }),
        expect.objectContaining({ action: "reject", enabled: true }),
      ]),
    );
  });

  it("scopes platform-specific suppression (grab_taiwan) without blocking forwarder_sandbox accept or broadcast, while enforcing same-platform, serviceBucket, and global incident_hold (R4-G)", async () => {
    const driverId = "drv-demo-001";
    const futureExpiry = new Date(
      Date.now() + 24 * 60 * 60 * 1000,
    ).toISOString();
    let currentSuppressionRows: Array<Record<string, unknown>> = [
      {
        source_incident_id: "EXT-GRAB-SUSP-1",
        driver_id: driverId,
        active: true,
        reason_code: "external_platform_suspension",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-GRAB-SUSP-1",
          driverId,
          active: true,
          reasonCode: "external_platform_suspension",
          platformCode: "grab_taiwan",
          reasonMessage: "Grab Taiwan temporary suspension",
          expiresAt: futureExpiry,
          liftedAt: null,
          auditId: "22222222-2222-4222-8222-222222222222",
        },
      },
    ];
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
        targetDriverId
          ? currentSuppressionRows.filter(
              (row) => row.driver_id === targetDriverId,
            )
          : currentSuppressionRows,
    };

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const grabAdapter = new SandboxAdapter();
    Object.defineProperty(grabAdapter, "platformCode", {
      value: "grab_taiwan",
    });
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter, grabAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    // 1. forwarder_sandbox order: broadcast + view accept.enabled=true + acceptForwardedOrder must ALL succeed under grab_taiwan suppression
    const sbxOrder1 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-sbx-1`,
      },
      "req-r4g-ingest-1",
    );
    const sbxBroadcast1 = await controller.broadcastOrder(
      sbxOrder1.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r4g-bcast-1",
    );
    expect(sbxBroadcast1.data.candidateDriverIds).toEqual([driverId]);

    const viewsEnv = await controller.listDriverTaskViews(
      driverIdentity(driverId),
      undefined,
      "req-r4g-views-1",
    );
    const sbxView = viewsEnv.data.items.find(
      (item) => item.taskId === sbxOrder1.mirrorOrderId,
    );
    expect(
      sbxView?.availableActions?.find((item) => item.action === "accept"),
    ).toMatchObject({ action: "accept", enabled: true });

    const sbxAccepted = await controller.acceptForwardedOrder(
      sbxOrder1.mirrorOrderId,
      driverIdentity(driverId),
      {},
      "req-r4g-acc-sbx",
    );
    expect(sbxAccepted.data.outcome).not.toBe("rejected");

    // 2. Same-platform (grab_taiwan) control: broadcast blocked (NO_ELIGIBLE_FORWARDER_CANDIDATES) and pre-broadcasted view accept disabled + MATCHING_SUPPRESSED
    const grabOrder1 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        platformCode: "grab_taiwan",
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-grab-1`,
      },
      "req-r4g-ingest-grab-1",
    );
    await expect(
      controller.broadcastOrder(
        grabOrder1.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-grab-1",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
    });

    // Broadcast grab order while clear, then re-apply grab_taiwan suppression -> accept is disabled & MATCHING_SUPPRESSED
    currentSuppressionRows = [];
    const grabOrder2 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        platformCode: "grab_taiwan",
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-grab-2`,
      },
      "req-r4g-ingest-grab-2",
    );
    await controller.broadcastOrder(
      grabOrder2.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r4g-bcast-grab-2",
    );
    currentSuppressionRows = [
      {
        source_incident_id: "EXT-GRAB-SUSP-1",
        driver_id: driverId,
        active: true,
        reason_code: "external_platform_suspension",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-GRAB-SUSP-1",
          driverId,
          active: true,
          reasonCode: "external_platform_suspension",
          platformCode: "grab_taiwan",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const grabView = await controller.getDriverTaskView(
      grabOrder2.mirrorOrderId,
      driverIdentity(driverId),
      undefined,
      "req-r4g-view-grab-2",
    );
    expect(
      grabView.data.availableActions?.find((item) => item.action === "accept"),
    ).toMatchObject({
      action: "accept",
      enabled: false,
      disabledReasonCode: "MATCHING_SUPPRESSED",
    });
    await expect(
      controller.acceptForwardedOrder(
        grabOrder2.mirrorOrderId,
        driverIdentity(driverId),
        {},
        "req-r4g-acc-grab-2",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });

    // 3. Global incident_hold (platformCode: null) blocks forwarder_sandbox as well
    currentSuppressionRows = [
      {
        source_incident_id: "INC-GLOBAL-R4G",
        driver_id: driverId,
        active: true,
        reason_code: "incident",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "INC-GLOBAL-R4G",
          driverId,
          active: true,
          reasonCode: "incident",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const sbxOrder2 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-sbx-2`,
      },
      "req-r4g-ingest-2",
    );
    await expect(
      controller.broadcastOrder(
        sbxOrder2.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-2",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
    });

    // 4. serviceBucket-scoped suppression via controller + service parity: blocks business_dispatch, allows standard_taxi
    currentSuppressionRows = [
      {
        source_incident_id: "EXT-BUCKET-CTL-1",
        driver_id: driverId,
        active: true,
        reason_code: "compliance_block",
        expires_at: futureExpiry,
        lifted_at: null,
        updated_at: "2026-12-14T00:00:00.000Z",
        record: {
          sourceIncidentId: "EXT-BUCKET-CTL-1",
          driverId,
          active: true,
          reasonCode: "compliance_block",
          serviceBucket: "business_dispatch",
          expiresAt: futureExpiry,
          liftedAt: null,
        },
      },
    ];
    const stdOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-std-1`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r4g-ingest-std-1",
    );
    await expect(
      controller.broadcastOrder(
        stdOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-std-1",
      ),
    ).resolves.toMatchObject({
      data: { candidateDriverIds: [driverId] },
    });
    const stdView = await controller.getDriverTaskView(
      stdOrder.mirrorOrderId,
      driverIdentity(driverId),
      undefined,
      "req-r4g-view-std-1",
    );
    expect(stdView.data.orderSummary?.serviceBucket).toBe("standard_taxi");
    expect(
      stdView.data.availableActions?.find((item) => item.action === "accept"),
    ).toMatchObject({ action: "accept", enabled: true });

    const bizOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4g-biz-1`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r4g-ingest-biz-1",
    );
    await expect(
      controller.broadcastOrder(
        bizOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r4g-bcast-biz-1",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
    });
  });

  it("exposes read-only terminal task views and opsInstructions on cancelled_by_platform / lost_race before acceptance, excludes active reject & unrelated drivers, and clears on re-dispatch (R4-F)", async () => {
    const candidateDriver = "drv-demo-001";
    const rejectingDriver = "drv-demo-004";
    const unrelatedDriver = "drv-unrelated-003";
    const nextDriver = "safety-op-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();

    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const cancelledOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4f-cancel`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r4f-ingest-cancel",
    );
    await forwarderService.broadcastOrder(
      cancelledOrder.mirrorOrderId,
      { candidateDriverIds: [candidateDriver, rejectingDriver] },
      "req-r4f-bcast-cancel",
    );
    await controller.rejectForwardedOrder(
      cancelledOrder.mirrorOrderId,
      driverIdentity(rejectingDriver),
      { reason: "busy" },
      "req-r4f-reject-2",
    );
    await forwarderService.syncNativeStatus(
      cancelledOrder.mirrorOrderId,
      { nativeStatus: "cancelled_by_platform" },
      "req-r4f-sync-cancel",
    );

    const candList = await controller.listDriverTaskViews(
      driverIdentity(candidateDriver),
      undefined,
      "req-r4f-list-cand",
    );
    expect(candList.data.items).toEqual([
      expect.objectContaining({
        taskId: cancelledOrder.mirrorOrderId,
        localStatus: "cancelled_by_platform",
        driverActionState: "read_only",
        availableActions: [],
        opsInstructions: [
          expect.objectContaining({
            kind: "cancelled_by_platform",
            taskId: cancelledOrder.mirrorOrderId,
            availableActions: [],
          }),
        ],
      }),
    ]);
    expect(candList.data.opsInstructions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "cancelled_by_platform",
          taskId: cancelledOrder.mirrorOrderId,
          availableActions: [],
        }),
      ]),
    );

    const candDetail = await controller.getDriverTaskView(
      cancelledOrder.mirrorOrderId,
      driverIdentity(candidateDriver),
      undefined,
      "req-r4f-detail-cand",
    );
    expect(candDetail.data).toMatchObject({
      taskId: cancelledOrder.mirrorOrderId,
      localStatus: "cancelled_by_platform",
      driverActionState: "read_only",
      availableActions: [],
      opsInstructions: [
        expect.objectContaining({
          kind: "cancelled_by_platform",
          taskId: cancelledOrder.mirrorOrderId,
        }),
      ],
    });

    // Rejecting and unrelated drivers must not see the terminal offer
    for (const excluded of [rejectingDriver, unrelatedDriver]) {
      const excludedList = await controller.listDriverTaskViews(
        driverIdentity(excluded),
        undefined,
        `req-r4f-list-${excluded}`,
      );
      expect(excludedList.data.items).toEqual([]);
      expect(excludedList.data.opsInstructions).toEqual([]);
      await expect(
        controller.getDriverTaskView(
          cancelledOrder.mirrorOrderId,
          driverIdentity(excluded),
          undefined,
          `req-r4f-detail-${excluded}`,
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }

    // Attempting accept or reject on unaccepted terminal offer must stay blocked without side effects
    await expect(
      controller.acceptForwardedOrder(
        cancelledOrder.mirrorOrderId,
        driverIdentity(candidateDriver),
        {},
        "req-r4f-try-acc",
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "DRIVER_TASK_VIEW_NOT_FOUND",
    });
    const tryRejectReadback = await controller.rejectForwardedOrder(
      cancelledOrder.mirrorOrderId,
      driverIdentity(candidateDriver),
      {},
      "req-r4f-try-rej",
    );
    expect(tryRejectReadback.data).toMatchObject({
      action: "reject",
      outcome: "cancelled_by_platform",
    });
    expect(tryRejectReadback.data.actionReceipt).toBeUndefined();
    expect(acceptSpy).not.toHaveBeenCalled();
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter((entry) => entry.requestId === "req-r4f-try-rej"),
    ).toEqual([]);

    // lost_race before acceptance also yields read-only terminal view & instruction
    const lostOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r4f-lost`,
      },
      "req-r4f-ingest-lost",
    );
    await forwarderService.broadcastOrder(
      lostOrder.mirrorOrderId,
      { candidateDriverIds: [candidateDriver] },
      "req-r4f-bcast-lost",
    );
    await forwarderService.syncNativeStatus(
      lostOrder.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r4f-sync-lost",
    );
    const lostDetail = await controller.getDriverTaskView(
      lostOrder.mirrorOrderId,
      driverIdentity(candidateDriver),
      undefined,
      "req-r4f-detail-lost",
    );
    expect(lostDetail.data).toMatchObject({
      taskId: lostOrder.mirrorOrderId,
      localStatus: "lost_race",
      driverActionState: "read_only",
      availableActions: [],
      opsInstructions: [
        expect.objectContaining({
          kind: "lost_race",
          taskId: lostOrder.mirrorOrderId,
        }),
      ],
    });

    // Re-dispatching cancelledOrder to nextDriver clears candidateDriver's old terminal visibility
    await forwarderService.broadcastOrder(
      cancelledOrder.mirrorOrderId,
      { candidateDriverIds: [nextDriver] },
      "req-r4f-rebcast",
    );
    await expect(
      controller.getDriverTaskView(
        cancelledOrder.mirrorOrderId,
        driverIdentity(candidateDriver),
        undefined,
        "req-r4f-detail-after-rebcast",
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "DRIVER_TASK_VIEW_NOT_FOUND",
    });
  });

  it("coalesces concurrent same-driver acceptForwardedOrder calls to one adapter.accept & shared auditId, supports re-dispatch, recovery, and competing drivers (R5-G)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();

    let gateAccept: (() => void) | null = null;
    let acceptCalls = 0;
    let shouldFailAccept = false;
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    vi.spyOn(sandboxAdapter, "accept").mockImplementation(async (input) => {
      acceptCalls += 1;
      if (gateAccept) {
        await new Promise<void>((resolve) => {
          const release = gateAccept;
          gateAccept = null;
          setTimeout(() => {
            release?.();
            resolve();
          }, 0);
        });
      }
      if (shouldFailAccept) {
        throw new Error("Simulated transient adapter failure");
      }
      return origAccept(input);
    });

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r5g-conc`,
      },
      "req-r5g-ingest",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r5g-bcast-1",
    );

    // 1) Concurrent same-driver acceptForwardedOrder -> 1 adapter.accept, identical auditId, 1 audit entry
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const origSpy = vi.mocked(sandboxAdapter.accept);
    let acceptEntered!: () => void;
    const acceptEnteredPromise = new Promise<void>((resolve) => {
      acceptEntered = resolve;
    });
    origSpy.mockImplementationOnce(async (input) => {
      acceptCalls += 1;
      acceptEntered();
      await firstGate;
      return origAccept(input);
    });

    const p1 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-conc-1",
    );
    await acceptEnteredPromise;
    const p2 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-conc-2",
    );
    releaseFirst();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(acceptCalls).toBe(1);
    expect(res1.data.outcome).toBe("accept_pending");
    expect(res2.data.outcome).toBe("accept_pending");
    expect(res1.data.actionReceipt?.auditId).toBeTruthy();
    expect(res2.data.actionReceipt?.auditId).toBe(
      res1.data.actionReceipt?.auditId,
    );
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            entry.actionName === "relay_driver_accept",
        ),
    ).toHaveLength(1);

    // 2) Re-dispatch same order -> accepts again with a fresh auditId
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r5g-bcast-2",
    );
    const reDispatchedRes = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-reaccept",
    );
    expect(acceptCalls).toBe(2);
    expect(reDispatchedRes.data.outcome).toBe("accept_pending");
    expect(reDispatchedRes.data.actionReceipt?.auditId).not.toBe(
      res1.data.actionReceipt?.auditId,
    );

    // 3) Failure recovery -> failed attempt clears in-flight entry; re-broadcast + retry succeeds
    const failOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r5g-rec`,
      },
      "req-r5g-ingest-rec",
    );
    await forwarderService.broadcastOrder(
      failOrder.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r5g-bcast-rec-1",
    );
    shouldFailAccept = true;
    const failedOutcome = await controller.acceptForwardedOrder(
      failOrder.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-rec-fail",
    );
    expect(failedOutcome.data.outcome).toBe("sync_failed");
    shouldFailAccept = false;
    await forwarderService.broadcastOrder(
      failOrder.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r5g-bcast-rec-2",
    );
    const recoveredOutcome = await controller.acceptForwardedOrder(
      failOrder.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-rec-ok",
    );
    expect(recoveredOutcome.data.outcome).toBe("accept_pending");
    expect(recoveredOutcome.data.actionReceipt?.auditId).toBeTruthy();

    // 4) Competing drivers A and B do not coalesce into each other; loser gets 404 without overwriting winner
    const raceOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r5g-race`,
      },
      "req-r5g-ingest-race",
    );
    await forwarderService.broadcastOrder(
      raceOrder.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r5g-bcast-race",
    );
    let releaseRaceA!: () => void;
    const raceAGate = new Promise<void>((resolve) => {
      releaseRaceA = resolve;
    });
    let raceAEntered!: () => void;
    const raceAEnteredPromise = new Promise<void>((resolve) => {
      raceAEntered = resolve;
    });
    origSpy.mockImplementationOnce(async (input) => {
      acceptCalls += 1;
      raceAEntered();
      await raceAGate;
      return origAccept(input);
    });
    const winP = controller.acceptForwardedOrder(
      raceOrder.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r5g-race-a",
    );
    await raceAEnteredPromise;
    const loseP = controller.acceptForwardedOrder(
      raceOrder.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r5g-race-b",
    );
    releaseRaceA();
    const [winSettled, loseSettled] = await Promise.allSettled([winP, loseP]);
    expect(winSettled.status).toBe("fulfilled");
    if (winSettled.status === "fulfilled") {
      expect(winSettled.value.data.outcome).toBe("accept_pending");
    }
    expect(loseSettled.status).toBe("rejected");
    if (loseSettled.status === "rejected") {
      expect(loseSettled.reason).toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }
    expect(
      forwarderService.getDriverTaskView(driverA, raceOrder.mirrorOrderId)
        .localStatus,
    ).toBe("accept_pending");
  });

  it("does not let stale in-flight accept success or failure mutate a re-broadcasted offer epoch (R6-B)", async () => {
    const driverA = "drv-demo-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    // Branch 1: stale adapter.accept resolves acknowledged after lost_race + re-broadcast
    const orderSuccess = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r6b-ok`,
      },
      "req-r6b-ing-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-bcast-1",
    );

    let entered1!: () => void;
    const entered1Promise = new Promise<void>((r) => {
      entered1 = r;
    });
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    acceptSpy.mockImplementationOnce(async (input) => {
      entered1();
      await gate1;
      return origAccept(input);
    });

    const staleSuccessPromise = controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-stale-ok",
    );
    await entered1Promise;
    await forwarderService.syncNativeStatus(
      orderSuccess.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r6b-lost-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-rebcast-1",
    );
    release1();

    await expect(staleSuccessPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderSuccess.mirrorOrderId)
        .localStatus,
    ).toBe("broadcasted");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderSuccess.mirrorOrderId,
        driverA,
      ),
    ).toBeNull();

    // New offer accepts normally
    const freshOk = await controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-fresh-ok",
    );
    expect(freshOk.data.outcome).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderSuccess.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r6b-fresh-ok");

    // Branch 2: stale adapter.accept throws after lost_race + re-broadcast
    const orderFail = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r6b-fail`,
      },
      "req-r6b-ing-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-bcast-2",
    );

    let entered2!: () => void;
    const entered2Promise = new Promise<void>((r) => {
      entered2 = r;
    });
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => {
      release2 = r;
    });
    acceptSpy.mockImplementationOnce(async () => {
      entered2();
      await gate2;
      throw new Error("Stale adapter failure");
    });

    const staleFailPromise = controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-stale-fail",
    );
    await entered2Promise;
    await forwarderService.syncNativeStatus(
      orderFail.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r6b-lost-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r6b-rebcast-2",
    );
    release2();

    await expect(staleFailPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderFail.mirrorOrderId)
        .localStatus,
    ).toBe("broadcasted");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderFail.mirrorOrderId,
        driverA,
      ),
    ).toBeNull();

    // New offer accepts normally after stale failure
    const freshAfterFail = await controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6b-fresh-after-fail",
    );
    expect(freshAfterFail.data.outcome).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderFail.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r6b-fresh-after-fail");
  });

  it("coalesces concurrent same-driver acceptForwardedOrder failures into one adapter.accept and one shared auditId, while isolating re-dispatch and competing drivers (R6-C)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    let acceptCalls = 0;
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r6c-fail`,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r6c-ingest",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r6c-bcast-1",
    );

    let entered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    acceptSpy.mockImplementationOnce(async () => {
      acceptCalls += 1;
      entered();
      await gate;
      throw new Error("Simulated concurrent adapter error");
    });

    const p1 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6c-conc-1",
    );
    await enteredPromise;
    const p2 = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6c-conc-2",
    );
    await Promise.resolve();
    release();

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(acceptCalls).toBe(1);
    expect(res1.data.outcome).toBe("sync_failed");
    expect(res2.data.outcome).toBe("sync_failed");
    expect(res1.data.actionReceipt?.auditId).toBeTruthy();
    expect(res2.data.actionReceipt?.auditId).toBe(
      res1.data.actionReceipt?.auditId,
    );
    expect(res2.data.actionReceipt?.requestId).toBe(
      res1.data.actionReceipt?.requestId,
    );
    expect(
      auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            (entry.actionName === "mark_forwarder_sync_failed" ||
              entry.actionName === "driver_accept_forwarded_order"),
        ),
    ).toHaveLength(1);

    // Re-dispatch to driverA (failing again) gets a distinct auditId from the previous round
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r6c-bcast-redispatch",
    );
    acceptSpy.mockImplementationOnce(async () => {
      acceptCalls += 1;
      throw new Error("Second round adapter failure");
    });
    const reDispatchFailRes = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r6c-redispatch-fail",
    );
    expect(acceptCalls).toBe(2);
    expect(reDispatchFailRes.data.outcome).toBe("sync_failed");
    expect(reDispatchFailRes.data.actionReceipt?.auditId).toBeTruthy();
    expect(reDispatchFailRes.data.actionReceipt?.auditId).not.toBe(
      res1.data.actionReceipt?.auditId,
    );

    // Re-dispatch to competing driverB gets an independent auditId
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverB] },
      "req-r6c-bcast-2",
    );
    acceptSpy.mockImplementationOnce(async (input) => {
      acceptCalls += 1;
      return origAccept(input);
    });
    const driverBRes = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r6c-driver-b",
    );
    expect(acceptCalls).toBe(3);
    expect(driverBRes.data.outcome).toBe("accept_pending");
    expect(driverBRes.data.actionReceipt?.auditId).not.toBe(
      res1.data.actionReceipt?.auditId,
    );
    expect(driverBRes.data.actionReceipt?.auditId).not.toBe(
      reDispatchFailRes.data.actionReceipt?.auditId,
    );
  });

  it("rejects stale accept 409 and never borrows the new round's requestId or auditId even after driver A accepts the re-broadcasted round (R7-B)", async () => {
    const driverA = "drv-demo-001";
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
    );
    const sandboxAdapter = new SandboxAdapter();
    const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");

    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    // Branch 1: stale adapter.accept succeeds AFTER driver A has already accepted the re-broadcasted round
    const orderSuccess = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7b-ok`,
      },
      "req-r7b-ing-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-bcast-1",
    );

    let entered1!: () => void;
    const entered1Promise = new Promise<void>((r) => {
      entered1 = r;
    });
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    acceptSpy.mockImplementationOnce(async (input) => {
      entered1();
      await gate1;
      return origAccept(input);
    });

    const staleSuccessPromise = controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7b-stale-ok",
    );
    await entered1Promise;
    await forwarderService.syncNativeStatus(
      orderSuccess.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r7b-lost-1",
    );
    await forwarderService.broadcastOrder(
      orderSuccess.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-rebcast-1",
    );

    // Driver A accepts the new round BEFORE the stale round finishes
    const newRoundOk = await controller.acceptForwardedOrder(
      orderSuccess.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7-new-1",
    );
    expect(newRoundOk.data.outcome).toBe("accept_pending");
    expect(newRoundOk.data.actionReceipt?.actionId).toBe("req-r7-new-1");
    expect(newRoundOk.data.actionReceipt?.requestId).toBe("req-r7-new-1");

    release1();
    await expect(staleSuccessPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderSuccess.mirrorOrderId)
        .localStatus,
    ).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderSuccess.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r7-new-1");

    // Branch 2: stale adapter.accept throws AFTER driver A has already accepted the re-broadcasted round
    const orderFail = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7b-fail`,
      },
      "req-r7b-ing-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-bcast-2",
    );

    let entered2!: () => void;
    const entered2Promise = new Promise<void>((r) => {
      entered2 = r;
    });
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => {
      release2 = r;
    });
    acceptSpy.mockImplementationOnce(async () => {
      entered2();
      await gate2;
      throw new Error("Stale adapter failure after new accept");
    });

    const staleFailPromise = controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7b-stale-fail",
    );
    await entered2Promise;
    await forwarderService.syncNativeStatus(
      orderFail.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r7b-lost-2",
    );
    await forwarderService.broadcastOrder(
      orderFail.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-rebcast-2",
    );

    const newRoundFailAfter = await controller.acceptForwardedOrder(
      orderFail.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7-new-2",
    );
    expect(newRoundFailAfter.data.outcome).toBe("accept_pending");
    expect(newRoundFailAfter.data.actionReceipt?.requestId).toBe(
      "req-r7-new-2",
    );

    release2();
    await expect(staleFailPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverTaskView(driverA, orderFail.mirrorOrderId)
        .localStatus,
    ).toBe("accept_pending");
    expect(
      forwarderService.getCanonicalAcceptRequestId(
        orderFail.mirrorOrderId,
        driverA,
      ),
    ).toBe("req-r7-new-2");

    // Branch 3: post-accept re-dispatch + new accept during controller loadMatchingSuppressions must not borrow round 2's receipt/auditId
    const orderPostAccept = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r7b-post`,
      },
      "req-r7b-ing-3",
    );
    await forwarderService.broadcastOrder(
      orderPostAccept.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r7b-bcast-3",
    );
    let round2AuditId: string | null = null;
    const origPrepare =
      regulatoryRegistryService.prepareMatchingSuppressions.bind(
        regulatoryRegistryService,
      );
    // Spy on prepareMatchingSuppressions during the post-accept read inside acceptForwardedOrder:
    // call 1 is inside assertDriverCanPerformForwardedAction, call 2 is inside acceptForwardedOrder post-accept
    const prepSpy = vi.spyOn(
      regulatoryRegistryService,
      "prepareMatchingSuppressions",
    );
    let prepCount = 0;
    prepSpy.mockImplementation(async (targetDriverId?: string) => {
      prepCount += 1;
      await origPrepare(targetDriverId);
      if (prepCount === 2) {
        await forwarderService.syncNativeStatus(
          orderPostAccept.mirrorOrderId,
          { nativeStatus: "lost_race" },
          "req-r7b-lost-3",
        );
        await forwarderService.broadcastOrder(
          orderPostAccept.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          "req-r7b-rebcast-3",
        );
        const r2 = await forwarderService.acceptForwardedOrder(
          orderPostAccept.mirrorOrderId,
          driverA,
          "req-r7-post-round2",
        );
        expect(r2.outcome).toBe("accept_pending");
        round2AuditId =
          auditNotificationService
            .listAuditLogs()
            .find((entry) => entry.requestId === "req-r7-post-round2")
            ?.auditId ?? null;
      }
    });

    const round1Resp = await controller.acceptForwardedOrder(
      orderPostAccept.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r7-post-round1",
    );
    prepSpy.mockRestore();
    expect(round2AuditId).toBeTruthy();
    expect(round1Resp.data.actionReceipt?.actionId).toBe("req-r7-post-round1");
    expect(round1Resp.data.actionReceipt?.requestId).toBe("req-r7-post-round1");
    expect(round1Resp.data.actionReceipt?.auditId).not.toBe(round2AuditId);
  });

  it("pins offerEpoch before the first async controller read so stale accept, reject, and relay reject 409/404 with zero side effects (R8-A)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let activeGate: GateState | null = null;
      const repoStubTyped = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          if (activeGate) {
            const g = activeGate;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return [];
        },
      };
      const armGate = (): GateState => {
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStubTyped as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGate,
        auditNotificationService,
        adapterAcceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) Same-driver re-broadcast ([driverA]) across acceptForwardedOrder / rejectForwardedOrder / relayDriverAccept
    for (const op of ["accept", "reject", "relay"] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8a-same-${op}`,
        },
        `req-r8a-ing-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r8a-b1-${op}`,
      );

      const gate = h.armGate();
      const pending =
        op === "accept"
          ? h.controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              driverIdentity(driverA),
              {},
              `req-r8a-stale-${op}`,
            )
          : op === "reject"
            ? h.controller.rejectForwardedOrder(
                ingested.mirrorOrderId,
                driverIdentity(driverA),
                { reason: "too_far" },
                `req-r8a-stale-${op}`,
              )
            : h.controller.relayDriverAccept(
                ingested.mirrorOrderId,
                { driverId: driverA },
                `req-r8a-stale-${op}`,
              );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r8a-lost-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r8a-b2-${op}`,
      );

      gate.release();
      await expect(pending).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.forwarderService.getDriverTaskView(driverA, ingested.mirrorOrderId)
          .localStatus,
      ).toBe("broadcasted");
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === ingested.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([driverA]);
      expect(
        h.auditNotificationService
          .listAuditLogs()
          .filter((entry) => entry.requestId === `req-r8a-stale-${op}`),
      ).toEqual([]);
    }

    // 2) Driver removed in re-broadcast ([driverB]) across all 3 controller calls -> 404 DRIVER_TASK_VIEW_NOT_FOUND
    for (const op of ["accept", "reject", "relay"] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8a-rem-${op}`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        `req-r8a-rem-ing-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r8a-rem-b1-${op}`,
      );

      const gate = h.armGate();
      const pending =
        op === "accept"
          ? h.controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              driverIdentity(driverA),
              {},
              `req-r8a-rem-stale-${op}`,
            )
          : op === "reject"
            ? h.controller.rejectForwardedOrder(
                ingested.mirrorOrderId,
                driverIdentity(driverA),
                { reason: "too_far" },
                `req-r8a-rem-stale-${op}`,
              )
            : h.controller.relayDriverAccept(
                ingested.mirrorOrderId,
                { driverId: driverA },
                `req-r8a-rem-stale-${op}`,
              );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r8a-rem-lost-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverB] },
        `req-r8a-rem-b2-${op}`,
      );

      gate.release();
      await expect(pending).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === ingested.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([driverB]);
    }

    // 3) Driver A already accepted round 2 before round-1 suppression read releases -> 409 FORWARDED_OFFER_SUPERSEDED, never borrows new-accept requestId
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8a-post-r2`,
        },
        "req-r8a-post-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8a-post-b1",
      );

      const gate = h.armGate();
      const oldAcceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "old-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        "req-r8a-post-lost",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8a-post-b2",
      );
      const newAcceptResp = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "new-accept",
      );
      expect(newAcceptResp.data.outcome).toBe("accept_pending");
      expect(newAcceptResp.data.actionReceipt?.requestId).toBe("new-accept");

      gate.release();
      await expect(oldAcceptPromise).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
      expect(
        h.forwarderService.getCanonicalAcceptRequestId(
          ingested.mirrorOrderId,
          driverA,
        ),
      ).toBe("new-accept");
    }
  });

  it("re-verifies latest status, candidate list, and action descriptor after service suppression read so cancelled, rejected, competing-accept, and manual-fallback orders never invoke adapter.accept (R8-B)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let loadCount = 0;
      let gateOnCallIndex: number | null = null;
      let activeGate: GateState | null = null;
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          loadCount += 1;
          if (
            gateOnCallIndex !== null &&
            loadCount === gateOnCallIndex &&
            activeGate
          ) {
            const g = activeGate;
            gateOnCallIndex = null;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return [];
        },
      };
      const armGateAtCall = (targetCall: number): GateState => {
        loadCount = 0;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        gateOnCallIndex = targetCall;
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGateAtCall,
        adapterAcceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) syncNativeStatus(cancelled_by_platform) while paused on 2nd suppression read (inside relayDriverAccept)
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-cancel`,
        },
        "req-r8b-cancel-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8b-cancel-bcast",
      );
      const gate = h.armGateAtCall(2);
      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-cancel-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "cancelled_by_platform" },
        "req-r8b-cancel-sync",
      );
      gate.release();
      await expect(acceptPromise).rejects.toMatchObject({
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }

    // 2) driverA rejectForwardedOrder succeeds while driverA's accept is paused on 2nd suppression read
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-reject`,
        },
        "req-r8b-reject-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8b-reject-bcast",
      );
      const gate = h.armGateAtCall(2);
      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-reject-accept",
      );
      await gate.enteredPromise;

      const rejectResp = await h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "declined" },
        "req-r8b-reject-cmd",
      );
      expect(rejectResp.data.outcome).toBe("rejected");
      gate.release();
      await expect(acceptPromise).rejects.toMatchObject({
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }

    // 3) Competing driverB accepts while driverA's accept is paused on 2nd suppression read -> 0 adapter calls for driverA
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-race`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r8b-race-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r8b-race-bcast",
      );
      const gate = h.armGateAtCall(2);
      const driverAAccept = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-race-a",
      );
      await gate.enteredPromise;

      const driverBAccept = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverB),
        {},
        "req-r8b-race-b",
      );
      expect(driverBAccept.data.outcome).toBe("accept_pending");
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);

      gate.release();
      await expect(driverAAccept).rejects.toMatchObject({
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
      expect(h.adapterAcceptSpy).toHaveBeenCalledWith(
        expect.objectContaining({ driverId: driverB }),
      );
    }

    // 4) engageManualFallback while paused on 2nd suppression read -> 403 ACTION_NOT_AUTHORIZED, 0 adapter calls
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r8b-fb`,
        },
        "req-r8b-fb-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r8b-fb-bcast",
      );
      const gate = h.armGateAtCall(2);
      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r8b-fb-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.engageManualFallback(
        ingested.mirrorOrderId,
        { reason: "ops_manual" },
        "req-r8b-fb-engage",
      );
      gate.release();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }
  });

  it("isolates reject and accept audit/receipt records across drivers and offer epochs even when x-request-id collides, while preserving coalescing and readback (R9-A)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let loadCount = 0;
      let gateOnCallIndex: number | null = null;
      let activeGate: GateState | null = null;
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          loadCount += 1;
          if (
            gateOnCallIndex !== null &&
            loadCount === gateOnCallIndex &&
            activeGate
          ) {
            const g = activeGate;
            gateOnCallIndex = null;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return [];
        },
      };
      const armGateAtCall = (targetCall: number): GateState => {
        loadCount = 0;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        gateOnCallIndex = targetCall;
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGateAtCall,
        auditNotificationService,
        adapterAcceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) Cross-driver reject with identical x-request-id
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9a-rej`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r9a-rej-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r9a-rej-bcast",
      );

      const gate = h.armGateAtCall(2);
      const rejectAPromise = h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "too_far" },
        "req-r9a-shared-reject",
      );
      await gate.enteredPromise;

      const rejectBResp = await h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverB),
        { reason: "busy" },
        "req-r9a-shared-reject",
      );
      gate.release();
      const rejectAResp = await rejectAPromise;

      expect(rejectAResp.data.actionReceipt?.actorId).toBe(driverA);
      expect(rejectBResp.data.actionReceipt?.actorId).toBe(driverB);
      expect(rejectAResp.data.actionReceipt?.auditId).toBeTruthy();
      expect(rejectBResp.data.actionReceipt?.auditId).toBeTruthy();
      expect(rejectAResp.data.actionReceipt?.auditId).not.toBe(
        rejectBResp.data.actionReceipt?.auditId,
      );
      const rejectLogs = h.auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            entry.actionName === "reject_forwarded_order",
        );
      expect(rejectLogs).toHaveLength(2);
      expect(new Set(rejectLogs.map((entry) => entry.actorId))).toEqual(
        new Set([driverA, driverB]),
      );
    }

    // 2) Cross-epoch accept with identical x-request-id (re-broadcast to B, and re-broadcast to A)
    for (const round2Driver of [driverB, driverA] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9a-acc-${round2Driver}`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        `req-r9a-acc-ing-${round2Driver}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        `req-r9a-acc-b1-${round2Driver}`,
      );

      const gate = h.armGateAtCall(3);
      const acceptRound1Promise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r9a-shared-accept",
      );
      await gate.enteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r9a-acc-lost-${round2Driver}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [round2Driver] },
        `req-r9a-acc-b2-${round2Driver}`,
      );

      const acceptRound2Resp = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(round2Driver),
        {},
        "req-r9a-shared-accept",
      );
      gate.release();
      const acceptRound1Resp = await acceptRound1Promise;

      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(2);
      expect(acceptRound1Resp.data.actionReceipt?.actorId).toBe(driverA);
      expect(acceptRound2Resp.data.actionReceipt?.actorId).toBe(round2Driver);
      expect(acceptRound1Resp.data.actionReceipt?.auditId).toBeTruthy();
      expect(acceptRound2Resp.data.actionReceipt?.auditId).toBeTruthy();
      expect(acceptRound1Resp.data.actionReceipt?.auditId).not.toBe(
        acceptRound2Resp.data.actionReceipt?.auditId,
      );
      const acceptLogs = h.auditNotificationService
        .listAuditLogs()
        .filter(
          (entry) =>
            entry.resourceId === ingested.mirrorOrderId &&
            entry.actionName === "relay_driver_accept",
        );
      expect(acceptLogs).toHaveLength(2);
      expect(new Set(acceptLogs.map((entry) => entry.auditId)).size).toBe(2);
    }

    // 3) Same-driver same-epoch idempotent readback still returns original accept auditId even after re-read
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9a-readback`,
        },
        "req-r9a-rb-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r9a-rb-b1",
      );
      const firstAccept = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r9a-rb-first",
      );
      const readbackAccept = await h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-r9a-rb-retry",
      );
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
      expect(readbackAccept.data.actionReceipt?.auditId).toBe(
        firstAccept.data.actionReceipt?.auditId,
      );
      expect(readbackAccept.data.actionReceipt?.requestId).toBe(
        "req-r9a-rb-first",
      );
    }
  });

  it("blocks rejectForwardedOrder with 403 when manual fallback engages mid-read, preserves manual fallback across in-flight adapter.accept success/failure until native sync, and never fabricates deadlineAt/expiresAt (R9-B)", async () => {
    const driverA = "drv-demo-001";
    const makeHarness = async () => {
      type GateState = {
        entered: () => void;
        release: () => void;
        enteredPromise: Promise<void>;
        releasePromise: Promise<void>;
      };
      let loadCount = 0;
      let gateOnCallIndex: number | null = null;
      let activeGate: GateState | null = null;
      let activeSuppressions: Array<Record<string, unknown>> = [];
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => {
          loadCount += 1;
          if (
            gateOnCallIndex !== null &&
            loadCount === gateOnCallIndex &&
            activeGate
          ) {
            const g = activeGate;
            gateOnCallIndex = null;
            activeGate = null;
            g.entered();
            await g.releasePromise;
          }
          return activeSuppressions;
        },
      };
      const armGateAtCall = (targetCall: number): GateState => {
        loadCount = 0;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((r) => {
          entered = r;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>((r) => {
          release = r;
        });
        activeGate = { entered, release, enteredPromise, releasePromise };
        gateOnCallIndex = targetCall;
        return activeGate;
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        armGateAtCall,
        setSuppressions: (rows: Array<Record<string, unknown>>) => {
          activeSuppressions = rows;
        },
        sandboxAdapter,
        origAccept,
        acceptSpy,
        forwarderService,
        controller,
      };
    };

    // 1) Mid-read engageManualFallback blocks rejectForwardedOrder inside service lock (403 ACTION_NOT_AUTHORIZED), while pure suppression still allows reject
    {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9b-rej`,
        },
        "req-r9b-rej-ing",
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r9b-rej-b1",
      );

      const gate = h.armGateAtCall(1);
      const rejectPromise = h.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "too_far" },
        "req-r9b-rej-stale",
      );
      await gate.enteredPromise;

      await h.forwarderService.engageManualFallback(
        ingested.mirrorOrderId,
        { reason: "ops_takeover", requestedBy: "ops-r9b-1" },
        "req-r9b-rej-fb",
      );

      const viewsWhilePaused = await h.controller.listDriverTaskViews(
        driverIdentity(driverA),
        undefined,
        "req-r9b-views-1",
      );
      const viewItem = viewsWhilePaused.data.items.find(
        (item) => item.taskId === ingested.mirrorOrderId,
      );
      expect(viewItem?.deadlineAt).toBeNull();
      expect(
        viewItem?.availableActions?.find((a) => a.action === "reject"),
      ).toMatchObject({
        action: "reject",
        enabled: false,
        disabledReasonCode: "MANUAL_FALLBACK_PENDING",
      });
      const fbInst = viewsWhilePaused.data.opsInstructions.find(
        (inst) =>
          inst.taskId === ingested.mirrorOrderId &&
          inst.kind === "manual_fallback_pending",
      );
      expect(fbInst).toBeDefined();
      expect(fbInst?.expiresAt).toBeUndefined();

      gate.release();
      await expect(rejectPromise).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === ingested.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([driverA]);

      // Pure suppression (no manual fallback) still permits rejectForwardedOrder
      const supOrder = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9b-sup-rej`,
        },
        "req-r9b-sup-ing",
      );
      await h.forwarderService.broadcastOrder(
        supOrder.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r9b-sup-b1",
      );
      h.setSuppressions([
        {
          suppressionId: "sup-r9b-1",
          driverId: driverA,
          status: "active",
          reason: "incident_hold",
          reasonMessage: "Active incident hold",
          platformCode: "drts",
          serviceBucket: "standard_taxi",
          effectiveStart: "2026-01-01T00:00:00.000Z",
          effectiveEnd: null,
          auditId: "aud-sup-r9b-1",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ]);
      const supReject = await h.controller.rejectForwardedOrder(
        supOrder.mirrorOrderId,
        driverIdentity(driverA),
        { reason: "suppressed_decline" },
        "req-r9b-sup-rej",
      );
      expect(supReject.data.outcome).toBe("rejected");
    }

    // 2) Delayed SandboxAdapter.accept (success AND failure) during engageManualFallback preserves manualFallback + queued reconciliationJob until syncNativeStatus resolves
    for (const branch of ["success", "failure"] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `${FORWARDER_SANDBOX_FIXTURES.inboundOrder.externalOrderId}-r9b-${branch}`,
        },
        `req-r9b-${branch}-ing`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r9b-${branch}-b1`,
      );

      let adapterEntered!: () => void;
      const adapterEnteredPromise = new Promise<void>((r) => {
        adapterEntered = r;
      });
      let adapterRelease!: () => void;
      const adapterGate = new Promise<void>((r) => {
        adapterRelease = r;
      });
      h.acceptSpy.mockImplementationOnce(async (input) => {
        adapterEntered();
        await adapterGate;
        if (branch === "failure") {
          throw new Error("Simulated slow adapter failure during fallback");
        }
        return h.origAccept(input);
      });

      const acceptPromise = h.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        `req-r9b-${branch}-acc`,
      );
      await adapterEnteredPromise;

      const engaged = await h.forwarderService.engageManualFallback(
        ingested.mirrorOrderId,
        {
          reason: `ops_takeover_${branch}`,
          requestedBy: `ops-${branch}`,
          notes: `manual-note-${branch}`,
        },
        `req-r9b-${branch}-fb`,
      );
      const expectedJobId = engaged.reconciliationJob?.reconciliationJobId;
      expect(expectedJobId).toBeTruthy();

      adapterRelease();
      const acceptResp = await acceptPromise;
      expect(acceptResp.data.outcome).toBe(
        branch === "success" ? "accept_pending" : "sync_failed",
      );

      const storedAfterAccept = h.forwarderService
        .listOrders()
        .find((o) => o.mirrorOrderId === ingested.mirrorOrderId);
      expect(storedAfterAccept?.manualFallback.required).toBe(true);
      expect(storedAfterAccept?.manualFallback.requestedBy).toBe(
        `ops-${branch}`,
      );
      expect(storedAfterAccept?.manualFallback.notes).toBe(
        `manual-note-${branch}`,
      );
      expect(storedAfterAccept?.reconciliationJob?.status).toBe("queued");
      if (branch === "failure") {
        expect(storedAfterAccept?.reconciliationJob?.reconciliationJobId).toBe(
          expectedJobId,
        );
        expect(storedAfterAccept?.reconciliationJob?.reason).toBe(
          "manual_fallback",
        );
      }

      const viewsAfterAccept = await h.controller.listDriverTaskViews(
        driverIdentity(driverA),
        undefined,
        `req-r9b-${branch}-v1`,
      );
      const afterItem = viewsAfterAccept.data.items.find(
        (item) => item.taskId === ingested.mirrorOrderId,
      );
      expect(afterItem?.requiresManualFallback).toBe(true);
      expect(afterItem?.deadlineAt).toBeNull();
      const afterInst = viewsAfterAccept.data.opsInstructions.find(
        (inst) =>
          inst.taskId === ingested.mirrorOrderId &&
          inst.kind === "manual_fallback_pending",
      );
      expect(afterInst).toBeDefined();
      expect(afterInst?.expiresAt).toBeUndefined();

      // Normal syncNativeStatus clears manualFallback + queued reconciliationJob + instructions
      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "confirmed_by_platform" },
        `req-r9b-${branch}-sync`,
      );
      const storedAfterSync = h.forwarderService
        .listOrders()
        .find((o) => o.mirrorOrderId === ingested.mirrorOrderId);
      expect(storedAfterSync?.manualFallback.required).toBe(false);
      expect(storedAfterSync?.reconciliationJob?.status).toBe("completed");
      const viewsAfterSync = await h.controller.listDriverTaskViews(
        driverIdentity(driverA),
        undefined,
        `req-r9b-${branch}-v2`,
      );
      expect(
        viewsAfterSync.data.opsInstructions.some(
          (inst) =>
            inst.taskId === ingested.mirrorOrderId &&
            (inst.kind === "manual_fallback_pending" ||
              inst.kind === "sync_failed"),
        ),
      ).toBe(false);
    }
  });

  it("enforces platform presence eligibility (bound_offline / reauth_required) across broadcast, taskView, acceptForwardedOrder, and relayDriverAccept, keeps other platforms & normal online eligible, and separates reauth instruction expiresAt from tokenExpiresAt (R10-A)", async () => {
    const driverId = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverId),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const makeHarness = async () => {
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const grabStubAdapter = {
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        capabilitySummary: {
          mode: "api" as const,
          productionStatus: "stub" as const,
          supportsInboundWebhook: true,
          supportsOutboundActions: true,
          supportedWebhookEvents: [],
          notes: [],
        },
        accept: vi.fn(async (input: { externalOrderId: string }) => ({
          acknowledged: true,
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          externalOrderId: input.externalOrderId,
          detail: "grab_stub_ok",
        })),
        reject: vi.fn(async (input: { externalOrderId: string }) => ({
          acknowledged: true,
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          externalOrderId: input.externalOrderId,
          detail: "grab_stub_reject",
        })),
        complete: vi.fn(),
        heartbeat: vi.fn(),
        fetchEarnings: vi.fn(),
        verifyWebhook: vi.fn(),
        getHealthSnapshot: vi.fn(async () => ({
          status: "healthy" as const,
          reason: "stub",
          credentialStatus: "valid",
          authStatus: "authenticated",
          webhookStatus: "active",
          rateLimitStatus: "ok",
          message: "ok",
          checkedAt: new Date().toISOString(),
        })),
      };
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter, grabStubAdapter as never],
        undefined,
        undefined,
        vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );
      return {
        auditNotificationService,
        adapterAcceptSpy,
        grabAcceptSpy: grabStubAdapter.accept,
        forwarderService,
        presenceService,
        presenceController,
        controller,
      };
    };

    // 1) bound_offline: getSummary canReceiveOrders=false -> broadcastOrder rejects;
    //    if broadcasted while online then setOffline -> taskView disables accept, accept & relayDriverAccept reject before adapter.accept,
    //    while another platform (grab_taiwan) remains eligible & acceptable.
    {
      const h = await makeHarness();
      const bound = await h.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r10a-bind-off",
      );
      const summary = await h.presenceController.getSummary(
        readWriteIdentity,
        undefined,
        "req-r10a-sum-off",
      );
      const sbx = summary.data.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      );
      expect(sbx?.bindingState).toBe("bound_offline");
      expect(sbx?.canReceiveOrders).toBe(false);

      const offlineOrder = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r10a-bound-offline-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r10a-ing-off",
      );
      await expect(
        h.forwarderService.broadcastOrder(
          offlineOrder.mirrorOrderId,
          { candidateDriverIds: [driverId] },
          "req-r10a-bcast-off",
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });

      // Another platform (grab_taiwan) is NOT blocked by forwarder_sandbox bound_offline
      const grabOrder = await h.forwarderService.ingestExternalOrder(
        {
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          externalOrderId: "r10a-grab-ok-1",
          payload: {
            pickupSummary: "台北車站",
            dropoffSummary: "松山機場",
            serviceBucket: "standard_taxi",
          },
        },
        "req-r10a-grab-ing",
      );
      await h.forwarderService.broadcastOrder(
        grabOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r10a-grab-bcast",
      );
      const grabAccept = await h.controller.acceptForwardedOrder(
        grabOrder.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r10a-grab-acc",
      );
      expect(grabAccept.data.outcome).toBe("accept_pending");
      expect(h.grabAcceptSpy).toHaveBeenCalledTimes(1);

      // Broadcast forwarder_sandbox while bound_online, then go offline before accept/view/relay
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      await h.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r10a-on-1",
      );
      const midOfflineOrder = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r10a-mid-offline-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r10a-ing-midoff",
      );
      await h.forwarderService.broadcastOrder(
        midOfflineOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r10a-bcast-midoff",
      );
      await h.presenceController.setOffline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r10a-setoff",
      );

      const viewAfterOffline = await h.controller.getDriverTaskView(
        midOfflineOrder.mirrorOrderId,
        readWriteIdentity,
        undefined,
        "req-r10a-view-off",
      );
      const acceptDesc = viewAfterOffline.data.availableActions?.find(
        (a) => a.action === "accept",
      );
      expect(acceptDesc?.enabled).toBe(false);
      expect(acceptDesc?.disabledReasonCode).toBe("PLATFORM_OFFLINE");

      await expect(
        h.controller.acceptForwardedOrder(
          midOfflineOrder.mirrorOrderId,
          readWriteIdentity,
          {},
          "req-r10a-acc-off",
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      await expect(
        h.forwarderService.relayDriverAccept(
          midOfflineOrder.mirrorOrderId,
          { driverId },
          "req-r10a-relay-off",
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }

    // 2) reauth_required (tokenExpiresAt = now - 2h): canReceiveOrders=false, broadcast rejects,
    //    and if broadcasted while online then token expires, view sets requiresReauth=true,
    //    accept disabled with PLATFORM_REAUTH_REQUIRED, reauth instruction omits expiresAt, and accept/relay reject.
    {
      const h = await makeHarness();
      const bound = await h.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r10a-bind-reauth",
      );
      const pastExpiry = new Date(
        Date.now() - 2 * 60 * 60 * 1000,
      ).toISOString();
      await h.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: pastExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r10a-reauth-on",
      );
      const summary = await h.presenceController.getSummary(
        readWriteIdentity,
        undefined,
        "req-r10a-sum-reauth",
      );
      const sbx = summary.data.presences.find(
        (p) => p.platformCode === "forwarder_sandbox",
      );
      expect(sbx?.bindingState).toBe("reauth_required");
      expect(sbx?.canReceiveOrders).toBe(false);
      const presenceReauthInst = summary.data.opsInstructions?.find(
        (i) => i.kind === "reauth_required",
      );
      expect(presenceReauthInst).toBeDefined();
      expect(presenceReauthInst?.expiresAt).toBeUndefined();

      const reauthOrder = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r10a-reauth-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r10a-ing-reauth",
      );
      await expect(
        h.forwarderService.broadcastOrder(
          reauthOrder.mirrorOrderId,
          { candidateDriverIds: [driverId] },
          "req-r10a-bcast-reauth",
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });

      // Broadcast while valid, then expire token before view/accept/relay
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      await h.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r10a-valid-on",
      );
      await h.forwarderService.broadcastOrder(
        reauthOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r10a-bcast-valid",
      );
      await h.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: pastExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r10a-expire-mid",
      );

      const viewReauth = await h.controller.getDriverTaskView(
        reauthOrder.mirrorOrderId,
        readWriteIdentity,
        undefined,
        "req-r10a-view-reauth",
      );
      expect(viewReauth.data.requiresReauth).toBe(true);
      const acceptDesc = viewReauth.data.availableActions?.find(
        (a) => a.action === "accept",
      );
      expect(acceptDesc?.enabled).toBe(false);
      expect(acceptDesc?.disabledReasonCode).toBe("PLATFORM_REAUTH_REQUIRED");
      const taskReauthInst = viewReauth.data.opsInstructions?.find(
        (i) => i.kind === "reauth_required",
      );
      expect(taskReauthInst?.expiresAt).toBeUndefined();

      await expect(
        h.controller.acceptForwardedOrder(
          reauthOrder.mirrorOrderId,
          readWriteIdentity,
          {},
          "req-r10a-acc-reauth",
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      await expect(
        h.forwarderService.relayDriverAccept(
          reauthOrder.mirrorOrderId,
          { driverId },
          "req-r10a-relay-reauth",
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }

    // 3) bound_online with valid token: full positive flow succeeds
    {
      const h = await makeHarness();
      const bound = await h.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r10a-bind-ok",
      );
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      await h.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r10a-on-ok",
      );
      const okOrder = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r10a-online-ok-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r10a-ing-ok",
      );
      await h.forwarderService.broadcastOrder(
        okOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r10a-bcast-ok",
      );
      const okView = await h.controller.getDriverTaskView(
        okOrder.mirrorOrderId,
        readWriteIdentity,
        undefined,
        "req-r10a-view-ok",
      );
      expect(okView.data.requiresReauth).toBe(false);
      expect(
        okView.data.availableActions?.find((a) => a.action === "accept")
          ?.enabled,
      ).toBe(true);
      const accepted = await h.controller.acceptForwardedOrder(
        okOrder.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r10a-acc-ok",
      );
      expect(accepted.data.outcome).toBe("accept_pending");
      expect(accepted.data.actionReceipt?.status).toBe("accepted");
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
    }
  });

  it("persists offerEpoch and driverActionAudits in ForwardedOrderRecord across ForwarderService restart, reconstructs receipts even without recent audit snapshot, isolates new rounds with colliding x-request-id, and preserves same-round coalescing (R10-C)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const storedOrders = new Map<string, string>();
    const storedHealth = new Map<string, string>();

    const dbStub = {
      isEnabled: () => true,
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          const mirrorOrderId = String(params?.[0]);
          const jsonRecord = String(params?.[6]);
          storedOrders.set(mirrorOrderId, jsonRecord);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          const platformCode = String(params?.[0]);
          const jsonRecord = String(params?.[3]);
          storedHealth.set(platformCode, jsonRecord);
          return { rows: [], rowCount: 1 };
        }
        const handledOrderSql = handleForwardedOrderClaimAndReadbackQuery(
          sql,
          params,
          {
            get: (id) => {
              const raw = storedOrders.get(id);
              return raw
                ? (JSON.parse(raw) as Record<string, unknown>)
                : undefined;
            },
            set: (id, record) => {
              storedOrders.set(id, JSON.stringify(record));
            },
            values: () =>
              [...storedOrders.values()].map(
                (raw) => JSON.parse(raw) as Record<string, unknown>,
              ),
          },
        );
        if (handledOrderSql) {
          return handledOrderSql;
        }
        if (sql.includes("FROM ops.phase1_adapter_health")) {
          return {
            rows: [...storedHealth.values()].map((raw) => ({
              record: JSON.parse(raw),
            })),
            rowCount: storedHealth.size,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const forwarderRepository = new ForwarderRepository(dbStub as never);
    const sharedAuditService = new AuditNotificationService();
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async () => [],
    };
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      sharedAuditService,
      new DriverProfileService(sharedAuditService),
      repoStub as never,
    );

    const createInstance = async (
      auditService = sharedAuditService,
      adapterSpyRef?: { spy: ReturnType<typeof vi.spyOn> },
    ) => {
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      if (adapterSpyRef) adapterSpyRef.spy = acceptSpy;
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditService,
        regulatoryRegistryService,
      );
      return { forwarderService, controller, acceptSpy };
    };

    // Round 1: driverA accepts with x-request-id "same-request" -> accept_pending
    const inst1 = await createInstance();
    const ingested = await inst1.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r10c-restart-001",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r10c-ing",
    );
    await inst1.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r10c-bcast-1",
    );
    const round1Accept = await inst1.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "same-request",
    );
    expect(round1Accept.data.outcome).toBe("accept_pending");
    expect(round1Accept.data.actionReceipt).toBeDefined();
    const round1AuditId = round1Accept.data.actionReceipt!.auditId;
    expect(round1Accept.data.actionReceipt!.requestId).toBe("same-request");

    // Restart 1: new ForwarderService sharing repo AND sharedAuditService
    const inst2 = await createInstance(sharedAuditService);
    const retryAfterRestart = await inst2.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "retry-1",
    );
    expect(retryAfterRestart.data.outcome).toBe("accept_pending");
    expect(retryAfterRestart.data.actionReceipt).toBeDefined();
    expect(retryAfterRestart.data.actionReceipt!.auditId).toBe(round1AuditId);
    expect(retryAfterRestart.data.actionReceipt!.requestId).toBe(
      "same-request",
    );
    expect(inst2.acceptSpy).toHaveBeenCalledTimes(0);

    // Restart 2: even with a fresh AuditNotificationService (no Round 1 snapshot!),
    // retry readback must STILL reconstruct the canonical ActionReceipt with round1AuditId
    const emptyAuditService = new AuditNotificationService();
    const initialEmptyAuditCount =
      emptyAuditService.getAuditLogsSnapshot().length;
    const instEmptyAudit = await createInstance(emptyAuditService);
    const retryNoSnapshot =
      await instEmptyAudit.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "retry-2",
      );
    expect(retryNoSnapshot.data.actionReceipt).toBeDefined();
    expect(retryNoSnapshot.data.actionReceipt!.auditId).toBe(round1AuditId);
    expect(retryNoSnapshot.data.actionReceipt!.requestId).toBe("same-request");
    expect(emptyAuditService.getAuditLogsSnapshot()).toHaveLength(
      initialEmptyAuditCount,
    );
    expect(
      emptyAuditService
        .getAuditLogsSnapshot()
        .filter((entry) => entry.moduleName === "forwarder"),
    ).toHaveLength(0);

    // Round 2: lost_race -> re-broadcast -> accept with colliding "same-request" must use new offerEpoch & distinct auditId
    await inst2.forwarderService.syncNativeStatus(
      ingested.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r10c-lost",
    );
    await inst2.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r10c-bcast-2",
    );
    const round2Accept = await inst2.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "same-request",
    );
    expect(round2Accept.data.outcome).toBe("accept_pending");
    expect(round2Accept.data.actionReceipt).toBeDefined();
    const round2AuditId = round2Accept.data.actionReceipt!.auditId;
    expect(round2AuditId).not.toBe(round1AuditId);
    expect(
      sharedAuditService
        .listAuditLogs()
        .filter((entry) => entry.actionName === "relay_driver_accept")
        .map((entry) => entry.auditId),
    ).toEqual(expect.arrayContaining([round1AuditId, round2AuditId]));

    // Same-round reject + restart + new-round reject with colliding x-request-id
    await inst2.forwarderService.syncNativeStatus(
      ingested.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r10c-lost-2",
    );
    await inst2.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r10c-bcast-3",
    );
    const round3Reject = await inst2.controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      { reason: "busy" },
      "same-reject-req",
    );
    expect(round3Reject.data.outcome).toBe("rejected");
    const round3RejectAuditId = round3Reject.data.actionReceipt!.auditId;

    // Restart after reject, re-broadcast round 4, reject with same x-request-id
    const inst3 = await createInstance(sharedAuditService);
    await inst3.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r10c-bcast-4",
    );
    const round4Reject = await inst3.controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      { reason: "busy" },
      "same-reject-req",
    );
    expect(round4Reject.data.outcome).toBe("rejected");
    expect(round4Reject.data.actionReceipt!.auditId).not.toBe(
      round3RejectAuditId,
    );

    // Same-round coalescing after restart still sends 1 adapter.accept and shares auditId
    let releaseCoalesced!: () => void;
    const coalescedGate = new Promise<void>((resolve) => {
      releaseCoalesced = resolve;
    });
    let coalescedEntered!: () => void;
    const coalescedEnteredPromise = new Promise<void>((resolve) => {
      coalescedEntered = resolve;
    });
    const spyRef = { spy: vi.fn() as unknown as ReturnType<typeof vi.spyOn> };
    const inst4 = await createInstance(sharedAuditService, spyRef);
    spyRef.spy.mockImplementationOnce(async () => {
      coalescedEntered();
      await coalescedGate;
      return {
        acknowledged: true,
        platformCode: "forwarder_sandbox",
        externalOrderId: "r10c-restart-001",
        detail: "ok",
      };
    });
    const p1 = inst4.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r10c-coal-1",
    );
    await coalescedEnteredPromise;
    const p2 = inst4.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r10c-coal-2",
    );
    releaseCoalesced();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(spyRef.spy).toHaveBeenCalledTimes(1);
    expect(r1.data.actionReceipt?.auditId).toBeDefined();
    expect(r2.data.actionReceipt?.auditId).toBe(r1.data.actionReceipt?.auditId);
    expect(r2.data.actionReceipt?.requestId).toBe("req-r10c-coal-1");
  });

  it("excludes never-bound required-binding platform drivers (not_bound / missing presence row) from broadcast, taskView, accept, and relay while keeping other platforms and owned dispatch unblocked (R11-A)", async () => {
    const driverId = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverId),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const makeHarness = async () => {
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const grabStubAdapter = {
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        capabilitySummary: {
          mode: "api" as const,
          productionStatus: "stub" as const,
          supportsInboundWebhook: true,
          supportsOutboundActions: true,
          supportedWebhookEvents: [],
          notes: [],
        },
        accept: vi.fn(async (input: { externalOrderId: string }) => ({
          acknowledged: true,
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          externalOrderId: input.externalOrderId,
          detail: "grab_stub_ok",
        })),
        reject: vi.fn(async (input: { externalOrderId: string }) => ({
          acknowledged: true,
          platformCode: GRAB_TAIWAN_PLATFORM_CODE,
          externalOrderId: input.externalOrderId,
          detail: "grab_stub_reject",
        })),
        complete: vi.fn(),
        heartbeat: vi.fn(),
        fetchEarnings: vi.fn(),
        verifyWebhook: vi.fn(),
        getHealthSnapshot: vi.fn(async () => ({
          status: "healthy" as const,
          reason: "stub",
          credentialStatus: "valid",
          authStatus: "authenticated",
          webhookStatus: "active",
          rateLimitStatus: "ok",
          message: "ok",
          checkedAt: new Date().toISOString(),
        })),
      };
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter, grabStubAdapter as never],
        undefined,
        undefined,
        vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );
      return {
        adapterAcceptSpy,
        grabAcceptSpy: grabStubAdapter.accept,
        forwarderService,
        presenceService,
        presenceController,
        controller,
      };
    };

    // 1) Never-bound driver: getSummary advertises bindable forwarder_sandbox as not_bound (canReceiveOrders=false)
    //    -> broadcastOrder must exclude drv-demo-001 (400 NO_ELIGIBLE_FORWARDER_CANDIDATES)
    const h = await makeHarness();
    const summary = await h.presenceController.getSummary(
      readWriteIdentity,
      undefined,
      "req-r11a-sum-unbound",
    );
    const bindableSbx = summary.data.bindablePlatforms?.find(
      (p) => p.platformCode === "forwarder_sandbox",
    );
    expect(bindableSbx?.bindingState).toBe("not_bound");
    expect(bindableSbx?.canReceiveOrders).toBe(false);
    expect(
      await h.presenceService.findDispatchBlockingPresence(driverId),
    ).toBeNull();

    const sbxOrder = await h.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r11a-never-bound-1",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r11a-ing-unbound",
    );
    await expect(
      h.forwarderService.broadcastOrder(
        sbxOrder.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r11a-bcast-unbound",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
    });

    // 2) Existing broadcasted offer (standard_taxi):
    //    never-bound / unbound driver must still see accept disabled and be rejected on accept & direct relayDriverAccept.
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();
    const bound1 = await h.presenceController.bindAccount(
      readWriteIdentity,
      { platformCode: "forwarder_sandbox" },
      undefined,
      "req-r11a-bind-d1",
    );
    await h.presenceController.setOnline(
      readWriteIdentity,
      {
        platformCode: "forwarder_sandbox",
        tokenExpiresAt: validExpiry,
        expectedAccountId: bound1.data.accountId,
        expectedBindingEpoch: bound1.data.bindingEpoch,
      },
      undefined,
      "req-r11a-on-d1",
    );
    await h.forwarderService.broadcastOrder(
      sbxOrder.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r11a-bcast-d1",
    );
    await h.presenceController.unbindAccount(
      readWriteIdentity,
      {
        platformCode: "forwarder_sandbox",
        expectedAccountId: bound1.data.accountId,
        expectedBindingEpoch: bound1.data.bindingEpoch,
        reason: "driver_unbind_test",
      },
      undefined,
      "req-r11a-unbind-d1",
    );

    const viewAfterUnbind = await h.controller.getDriverTaskView(
      sbxOrder.mirrorOrderId,
      readWriteIdentity,
      undefined,
      "req-r11a-view-unbound",
    );
    const acceptDesc = viewAfterUnbind.data.availableActions?.find(
      (a) => a.action === "accept",
    );
    expect(acceptDesc?.enabled).toBe(false);
    expect(acceptDesc?.disabledReasonCode).toBe("PLATFORM_ACCOUNT_NOT_BOUND");
    await expect(
      h.controller.acceptForwardedOrder(
        sbxOrder.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r11a-acc-unbound",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    await expect(
      h.forwarderService.relayDriverAccept(
        sbxOrder.mirrorOrderId,
        { driverId },
        "req-r11a-relay-unbound",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);

    // 2b) Simulate a truly never-bound driver (zero row in presence store) on an existing broadcasted offer:
    const emptyPresenceService = new PlatformPresenceService(
      undefined,
      h.forwarderService,
      undefined,
      new SandboxAdapter(),
    );
    const neverBoundController = new ForwarderController(
      h.forwarderService,
      new AuditNotificationService(),
      undefined,
      emptyPresenceService,
    );
    const neverBoundView = await neverBoundController.getDriverTaskView(
      sbxOrder.mirrorOrderId,
      readWriteIdentity,
      undefined,
      "req-r11a-view-never-bound",
    );
    const neverBoundAcceptDesc = neverBoundView.data.availableActions?.find(
      (a) => a.action === "accept",
    );
    expect(neverBoundAcceptDesc?.enabled).toBe(false);
    expect(neverBoundAcceptDesc?.disabledReasonCode).toBe(
      "PLATFORM_ACCOUNT_NOT_BOUND",
    );
    await expect(
      neverBoundController.acceptForwardedOrder(
        sbxOrder.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r11a-acc-never-bound",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    await expect(
      h.forwarderService.relayDriverAccept(
        sbxOrder.mirrorOrderId,
        { driverId },
        "req-r11a-relay-never-bound",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);

    // Restore original presence provider on h.forwarderService for remaining checks
    h.forwarderService.registerPlatformPresenceProvider((d, p) =>
      h.presenceService.getDriverPlatformPresenceForForwarder(d, p),
    );

    // Non-required-binding platform (grab_taiwan) remains eligible without binding,
    // and re-bound+online driver can accept forwarder_sandbox.
    const grabOrder = await h.forwarderService.ingestExternalOrder(
      {
        platformCode: GRAB_TAIWAN_PLATFORM_CODE,
        externalOrderId: "r11a-grab-unbound-ok-1",
        payload: {
          pickupSummary: "台北車站",
          dropoffSummary: "松山機場",
          serviceBucket: "standard_taxi",
        },
      },
      "req-r11a-grab-ing",
    );
    await h.forwarderService.broadcastOrder(
      grabOrder.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r11a-grab-bcast",
    );
    const grabAcc = await h.controller.acceptForwardedOrder(
      grabOrder.mirrorOrderId,
      readWriteIdentity,
      {},
      "req-r11a-grab-acc",
    );
    expect(grabAcc.data.outcome).toBe("accept_pending");
    expect(h.grabAcceptSpy).toHaveBeenCalledTimes(1);

    const rebound1 = await h.presenceController.bindAccount(
      readWriteIdentity,
      { platformCode: "forwarder_sandbox" },
      undefined,
      "req-r11a-rebind-d1",
    );
    await h.presenceController.setOnline(
      readWriteIdentity,
      {
        platformCode: "forwarder_sandbox",
        tokenExpiresAt: validExpiry,
        expectedAccountId: rebound1.data.accountId,
        expectedBindingEpoch: rebound1.data.bindingEpoch,
      },
      undefined,
      "req-r11a-reon-d1",
    );
    const sbxAcc = await h.controller.acceptForwardedOrder(
      sbxOrder.mirrorOrderId,
      readWriteIdentity,
      {},
      "req-r11a-d1-acc",
    );
    expect(sbxAcc.data.outcome).toBe("accept_pending");
    expect(sbxAcc.data.actionReceipt?.status).toBe("accepted");
    expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
  });

  it("authorizes a bound/online driver to reject a broadcasted forwarded order using real-time presence, while preserving the unbound-driver reject restriction (R12-A)", async () => {
    const driverId = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverId),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async () => [],
    };
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      repoStub as never,
    );
    const vehicleEligibilityService = new VehicleEligibilityService(
      regulatoryRegistryService,
      auditNotificationService,
    );
    const sandboxAdapter = new SandboxAdapter();
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
      undefined,
      undefined,
      vehicleEligibilityService,
    );
    await forwarderService.onModuleInit();
    const presenceService = new PlatformPresenceService(
      undefined,
      forwarderService,
      undefined,
      sandboxAdapter,
    );
    const presenceController = new PlatformPresenceController(
      presenceService,
      auditNotificationService,
    );
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
      presenceService,
    );
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    // 1) Bound + online driver, no suppression: getDriverTaskView already
    // reports reject.enabled=true (controller-level pre-check resolves
    // presence correctly), but the service's own internal re-check used to
    // call mapForwardedOrderToView(canonical) WITHOUT presence, synthesizing
    // a PLATFORM_ACCOUNT_NOT_BOUND blockingReason that disabled reject too
    // -> 403 ACTION_NOT_AUTHORIZED even though the driver is bound/online.
    const bound = await presenceController.bindAccount(
      readWriteIdentity,
      { platformCode: "forwarder_sandbox" },
      undefined,
      "req-r12a-bind-1",
    );
    await presenceController.setOnline(
      readWriteIdentity,
      {
        platformCode: "forwarder_sandbox",
        tokenExpiresAt: validExpiry,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: bound.data.bindingEpoch,
      },
      undefined,
      "req-r12a-online-1",
    );
    const order = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12a-legit-reject-1",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r12a-ing-1",
    );
    await forwarderService.broadcastOrder(
      order.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r12a-bcast-1",
    );

    const viewBeforeReject = await controller.getDriverTaskView(
      order.mirrorOrderId,
      readWriteIdentity,
      undefined,
      "req-r12a-view-1",
    );
    const rejectDescBefore = viewBeforeReject.data.availableActions?.find(
      (a) => a.action === "reject",
    );
    expect(rejectDescBefore?.enabled).toBe(true);

    const rejected = await controller.rejectForwardedOrder(
      order.mirrorOrderId,
      readWriteIdentity,
      { reason: "too_far" },
      "req-r12a-reject-1",
    );
    expect(rejected.data.outcome).toBe("rejected");
    expect(rejected.data.actionReceipt?.status).toBe("completed");
    expect(rejected.data.actionReceipt?.auditId).toBeTruthy();
    expect(() =>
      forwarderService.getDriverTaskView(driverId, order.mirrorOrderId),
    ).toThrow(expect.objectContaining({ code: "DRIVER_TASK_VIEW_NOT_FOUND" }));

    // 2) Preserve the pre-existing restriction: an unbound driver on a
    // different broadcasted offer must still be denied reject.
    const unboundOrder = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12a-unbound-reject-1",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r12a-ing-2",
    );
    const rebound = await presenceController.bindAccount(
      readWriteIdentity,
      { platformCode: "forwarder_sandbox" },
      undefined,
      "req-r12a-rebind-2",
    );
    await presenceController.setOnline(
      readWriteIdentity,
      {
        platformCode: "forwarder_sandbox",
        tokenExpiresAt: validExpiry,
        expectedAccountId: rebound.data.accountId,
        expectedBindingEpoch: rebound.data.bindingEpoch,
      },
      undefined,
      "req-r12a-reonline-2",
    );
    await forwarderService.broadcastOrder(
      unboundOrder.mirrorOrderId,
      { candidateDriverIds: [driverId] },
      "req-r12a-bcast-2",
    );
    await presenceController.unbindAccount(
      readWriteIdentity,
      {
        platformCode: "forwarder_sandbox",
        expectedAccountId: rebound.data.accountId,
        expectedBindingEpoch: rebound.data.bindingEpoch,
        reason: "r12a_unbind_before_reject",
      },
      undefined,
      "req-r12a-unbind-2",
    );
    await expect(
      controller.rejectForwardedOrder(
        unboundOrder.mirrorOrderId,
        readWriteIdentity,
        { reason: "too_far" },
        "req-r12a-reject-unbound",
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(
      forwarderService.getDriverTaskView(driverId, unboundOrder.mirrorOrderId)
        .allowedActions,
    ).toEqual(["accept", "reject"]);
  });

  it("pins offerEpoch before the controller's very first presence-backed async read (getDriverTaskViewForRead) so a round-1 accept/reject/relay paused there cannot land in round 2 (R12-B)", async () => {
    const driverId = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverId),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const makeHarness = async () => {
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      const nowIso = new Date().toISOString();
      const storedPresenceRow = {
        driver_id: driverId,
        platform_code: "forwarder_sandbox",
        account_id: "sbx-acc-r12b-1",
        online_status: "online",
        eligibility: "eligible",
        token_expires_at: validExpiry,
        reauth_required: false,
        last_online_at: nowIso,
        last_offline_at: null,
        last_heartbeat_at: nowIso,
        updated_at: nowIso,
        record: {
          _bindingEpoch: "epoch-r12b-1",
          _rowVersion: 1,
        },
      };
      let listByDriverCount = 0;
      let onListByDriverHook: ((callIndex: number) => Promise<void>) | null =
        null;
      const presenceDbStub = {
        isEnabled: () => true,
        query: vi.fn(async (sql: string) => {
          if (sql.includes("FROM ops.phase1_platform_presence")) {
            listByDriverCount += 1;
            const callIndex = listByDriverCount;
            if (onListByDriverHook) {
              await onListByDriverHook(callIndex);
            }
            return { rows: [storedPresenceRow], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
      };
      const repoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      };
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        repoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        undefined,
        undefined,
        vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceRepo = new PlatformPresenceRepository(
        presenceDbStub as never,
      );
      const presenceService = new PlatformPresenceService(
        presenceRepo,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      // 3-argument ForwarderController: presence is resolved via
      // forwarderService.registerPlatformPresenceProvider (wired by
      // PlatformPresenceService's constructor), matching R11-B.
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        forwarderService,
        presenceService,
        controller,
        auditNotificationService,
        adapterAcceptSpy,
        resetListByDriverCount: () => {
          listByDriverCount = 0;
        },
        setListByDriverHook: (
          fn: ((callIndex: number) => Promise<void>) | null,
        ) => {
          onListByDriverHook = fn;
        },
      };
    };

    for (const op of ["accept", "reject", "relay"] as const) {
      const h = await makeHarness();
      const ingested = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `r12b-same-driver-${op}`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r12b-ing-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        `req-r12b-b1-${op}`,
      );

      h.resetListByDriverCount();
      let gateEntered!: () => void;
      const gateEnteredPromise = new Promise<void>((r) => {
        gateEntered = r;
      });
      let gateRelease!: () => void;
      const gateReleasePromise = new Promise<void>((r) => {
        gateRelease = r;
      });
      // Pause ONLY the 1st listByDriver read: the one made inside
      // getDriverTaskViewForRead, which the controller's authorization
      // pre-check (assertDriverCanPerformForwardedAction) awaits BEFORE it
      // used to capture offerEpoch.
      h.setListByDriverHook(async (callIndex) => {
        if (callIndex === 1) {
          gateEntered();
          await gateReleasePromise;
        }
      });

      const pending =
        op === "accept"
          ? h.controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              `req-r12b-stale-${op}`,
            )
          : op === "reject"
            ? h.controller.rejectForwardedOrder(
                ingested.mirrorOrderId,
                readWriteIdentity,
                { reason: "too_far" },
                `req-r12b-stale-${op}`,
              )
            : h.controller.relayDriverAccept(
                ingested.mirrorOrderId,
                { driverId },
                `req-r12b-stale-${op}`,
              );
      await gateEnteredPromise;

      await h.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r12b-lost-${op}`,
      );
      await h.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        `req-r12b-b2-${op}`,
      );

      h.setListByDriverHook(null);
      gateRelease();
      await expect(pending).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.forwarderService.getDriverTaskView(driverId, ingested.mirrorOrderId)
          .localStatus,
      ).toBe("broadcasted");
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === ingested.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([driverId]);
      expect(
        h.auditNotificationService
          .listAuditLogs()
          .filter((entry) => entry.requestId === `req-r12b-stale-${op}`),
      ).toEqual([]);
    }
  });

  it("re-checks matching suppressions after the final repository readback in broadcastOrder so a suppression activated during that readback excludes the driver (R12-C)", async () => {
    const driverId = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverId),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const makeHarness = async (suppressionBucket: string) => {
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      let suppressionActive = false;
      let findByIdentityCount = 0;
      let onFindByIdentityHook: ((callIndex: number) => Promise<void>) | null =
        null;

      const buildSuppressionRow = () => {
        if (!suppressionActive) return [];
        const nowIso = new Date().toISOString();
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        return [
          {
            source_incident_id: "inc-r12c-1",
            driver_id: driverId,
            active: true,
            reason_code: "INCIDENT_SUPPRESSION",
            expires_at: expiresAt,
            lifted_at: null,
            updated_at: nowIso,
            record: {
              suppressionId: "incident:inc-r12c-1",
              sourceIncidentId: "inc-r12c-1",
              driverId,
              reasonCode: "INCIDENT_SUPPRESSION",
              active: true,
              platformCode: "forwarder_sandbox",
              serviceBucket: suppressionBucket,
              expiresAt,
              liftedAt: null,
              updatedAt: nowIso,
            },
          },
        ];
      };

      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: vi.fn(async () =>
          buildSuppressionRow(),
        ),
      };
      const forwarderDbStub = {
        isEnabled: () => true,
        query: vi.fn(async (sql: string) => {
          if (
            sql.includes("FROM ops.phase1_forwarded_orders") &&
            sql.includes("SELECT record")
          ) {
            findByIdentityCount += 1;
            const callIndex = findByIdentityCount;
            if (onFindByIdentityHook) {
              await onFindByIdentityHook(callIndex);
            }
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 1 };
        }),
      };

      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        registryRepoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sandboxAdapter = new SandboxAdapter();
      const forwarderRepository = new ForwarderRepository(
        forwarderDbStub as never,
      );
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
        undefined,
        vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );

      const bound = await presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r12c-bind",
      );
      await presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r12c-online",
      );

      return {
        forwarderService,
        controller,
        resetFindByIdentityCount: () => {
          findByIdentityCount = 0;
        },
        setFindByIdentityHook: (
          fn: ((callIndex: number) => Promise<void>) | null,
        ) => {
          onFindByIdentityHook = fn;
        },
        activateSuppression: () => {
          suppressionActive = true;
        },
      };
    };

    // 1) Same-scope (standard_taxi) suppression activated during broadcastOrder's
    // final post-filter repository readback (the 2nd findOrderByIdentity call)
    // must still exclude the driver -> 400 NO_ELIGIBLE_FORWARDER_CANDIDATES,
    // zero candidates written.
    {
      const h = await makeHarness("standard_taxi");
      const order = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r12c-late-suppression-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r12c-ing-1",
      );
      h.resetFindByIdentityCount();
      h.setFindByIdentityHook(async (callIndex) => {
        if (callIndex === 2) {
          h.activateSuppression();
        }
      });
      await expect(
        h.controller.broadcastOrder(
          order.mirrorOrderId,
          { candidateDriverIds: [driverId] },
          "req-r12c-bcast-1",
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === order.mirrorOrderId)
          ?.candidateDriverIds,
      ).toEqual([]);
      expect(
        h.forwarderService
          .listOrders()
          .find((o) => o.mirrorOrderId === order.mirrorOrderId)?.status,
      ).toBe("received");
    }

    // 2) Positive control: a suppression on a DIFFERENT serviceBucket
    // (business_dispatch) activated at the same point must NOT block a
    // standard_taxi broadcast.
    {
      const h = await makeHarness("business_dispatch");
      const order = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r12c-other-bucket-ok-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r12c-ing-2",
      );
      h.resetFindByIdentityCount();
      h.setFindByIdentityHook(async (callIndex) => {
        if (callIndex === 2) {
          h.activateSuppression();
        }
      });
      const broadcast = await h.controller.broadcastOrder(
        order.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r12c-bcast-2",
      );
      expect(broadcast.data.candidateDriverIds).toEqual([driverId]);
    }
  });

  it("lets a list/detail read discover an order ingested after its own onModuleInit hydration and sync a terminal state another instance already committed (R12-D)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const storedOrders = new Map<string, Record<string, unknown>>();

    const dbStub = {
      isEnabled: () => true,
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          const mirrorOrderId = String(params?.[0]);
          const jsonRecord = String(params?.[6]);
          const incoming = JSON.parse(jsonRecord) as Record<string, unknown>;
          const existing = storedOrders.get(mirrorOrderId);
          if (existing) {
            const existingEpoch = resolveEffectiveEpochInSqlStub(existing);
            const incomingEpoch = resolveEffectiveEpochInSqlStub(incoming);
            if (
              String(incoming.updatedAt ?? "") <
                String(existing.updatedAt ?? "") ||
              incomingEpoch < existingEpoch
            ) {
              return { rows: [], rowCount: 0 };
            }
            if (
              incoming.status === "broadcasted" &&
              existing.status === "broadcasted" &&
              incomingEpoch === existingEpoch &&
              existing.acceptRelayClaims &&
              typeof existing.acceptRelayClaims === "object" &&
              !Array.isArray(existing.acceptRelayClaims)
            ) {
              const incomingCandidates = Array.isArray(
                incoming.candidateDriverIds,
              )
                ? (incoming.candidateDriverIds as string[])
                : [];
              const incomingAudits = Array.isArray(incoming.driverActionAudits)
                ? (incoming.driverActionAudits as Array<{
                    action?: string;
                    driverId?: string;
                    offerEpoch?: unknown;
                  }>)
                : [];
              const violatesDispatchedClaim = Object.entries(
                existing.acceptRelayClaims as Record<
                  string,
                  { state?: string; offerEpoch?: unknown }
                >,
              ).some(
                ([claimDriverId, claimVal]) =>
                  claimVal &&
                  typeof claimVal === "object" &&
                  claimVal.state === "dispatched" &&
                  Number(claimVal.offerEpoch) === existingEpoch &&
                  (!incomingCandidates.includes(claimDriverId) ||
                    incomingAudits.some(
                      (audit) =>
                        audit?.action === "reject" &&
                        audit?.driverId === claimDriverId &&
                        Number(audit?.offerEpoch) === existingEpoch,
                    )),
              );
              if (violatesDispatchedClaim) {
                return { rows: [], rowCount: 0 };
              }
            }
            if (
              incoming.status !== "broadcasted" &&
              incomingEpoch === existingEpoch &&
              existing.acceptRelayClaims &&
              typeof existing.acceptRelayClaims === "object" &&
              !Array.isArray(existing.acceptRelayClaims)
            ) {
              const incomingClaims =
                incoming.acceptRelayClaims &&
                typeof incoming.acceptRelayClaims === "object" &&
                !Array.isArray(incoming.acceptRelayClaims)
                  ? (incoming.acceptRelayClaims as Record<
                      string,
                      {
                        state?: string;
                        offerEpoch?: unknown;
                        claimId?: unknown;
                      }
                    >)
                  : {};
              const dropsOrMutatesDispatchedClaim = Object.entries(
                existing.acceptRelayClaims as Record<
                  string,
                  {
                    state?: string;
                    offerEpoch?: unknown;
                    claimId?: unknown;
                  }
                >,
              ).some(([claimDriverId, claimVal]) => {
                if (
                  !claimVal ||
                  typeof claimVal !== "object" ||
                  claimVal.state !== "dispatched" ||
                  Number(claimVal.offerEpoch) !== existingEpoch
                ) {
                  return false;
                }
                const nextClaim = incomingClaims[claimDriverId];
                return (
                  !nextClaim ||
                  typeof nextClaim !== "object" ||
                  nextClaim.state !== "dispatched" ||
                  Number(nextClaim.offerEpoch) !== existingEpoch ||
                  (nextClaim.claimId ?? null) !== (claimVal.claimId ?? null)
                );
              });
              if (dropsOrMutatesDispatchedClaim) {
                return { rows: [], rowCount: 0 };
              }
            }
            if (
              incoming.status === "broadcasted" &&
              incomingEpoch === existingEpoch
            ) {
              if (
                existing.acceptRelayClaims &&
                typeof existing.acceptRelayClaims === "object" &&
                !Array.isArray(existing.acceptRelayClaims)
              ) {
                incoming.acceptRelayClaims = JSON.parse(
                  JSON.stringify(existing.acceptRelayClaims),
                );
              } else if (
                existing.acceptRelayClaims === undefined ||
                existing.acceptRelayClaims === null
              ) {
                delete incoming.acceptRelayClaims;
              }
            }
          }
          storedOrders.set(mirrorOrderId, incoming);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          return { rows: [], rowCount: 1 };
        }
        const handledOrderSql = handleForwardedOrderClaimAndReadbackQuery(
          sql,
          params,
          {
            get: (id) => storedOrders.get(id),
            set: (id, record) => {
              storedOrders.set(id, record);
            },
            values: () => storedOrders.values(),
          },
        );
        if (handledOrderSql) {
          return handledOrderSql;
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const forwarderRepository = new ForwarderRepository(dbStub as never);
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const createInstance = async () => {
      const sandboxAdapter = new SandboxAdapter();
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return { forwarderService, controller };
    };

    // "cold": starts before the writer ingests/broadcasts anything.
    const cold = await createInstance();

    // Writer ingests + broadcasts on its own instance.
    const writer = await createInstance();
    const ingested = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12d-cross-instance-1",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r12d-ing",
    );
    await writer.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r12d-bcast-1",
    );

    // "warm": starts only after the broadcast above, so its own onModuleInit
    // hydration already picked the order up.
    const warm = await createInstance();

    // cold's list must discover the order it never locally hydrated.
    const coldList = await cold.controller.listDriverTaskViews(
      driverIdentity(driverA),
      undefined,
      "req-r12d-cold-list",
    );
    expect(coldList.data.items).toEqual([
      expect.objectContaining({
        taskId: ingested.mirrorOrderId,
        localStatus: "broadcasted",
      }),
    ]);

    // cold's single-item detail read must also discover it directly (e.g. a
    // deep link that never went through the list endpoint on this instance).
    const cold2 = await createInstance();
    const coldDetail = await cold2.controller.getDriverTaskView(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      undefined,
      "req-r12d-cold-detail",
    );
    expect(coldDetail.data.localStatus).toBe("broadcasted");

    // An unrelated driver must never see this order via the same discovery path.
    const coldListUnrelated = await createInstance();
    const unrelatedList =
      await coldListUnrelated.controller.listDriverTaskViews(
        driverIdentity(driverB),
        undefined,
        "req-r12d-cold-list-unrelated",
      );
    expect(unrelatedList.data.items).toEqual([]);

    // Writer advances the order to a terminal state without driverA ever accepting.
    await writer.forwarderService.syncNativeStatus(
      ingested.mirrorOrderId,
      { nativeStatus: "cancelled_by_platform" },
      "req-r12d-sync-cancel",
    );

    // warm already knew about the order before the cancellation; its list
    // must not keep reporting the pre-cancellation broadcasted/accept-enabled
    // state as if it were still fresh/live.
    const warmList = await warm.controller.listDriverTaskViews(
      driverIdentity(driverA),
      undefined,
      "req-r12d-warm-list",
    );
    expect(warmList.data.items).toEqual([
      expect.objectContaining({
        taskId: ingested.mirrorOrderId,
        localStatus: "cancelled_by_platform",
        driverActionState: "read_only",
        availableActions: [],
      }),
    ]);
    const warmDetail = await warm.controller.getDriverTaskView(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      undefined,
      "req-r12d-warm-detail",
    );
    expect(warmDetail.data.localStatus).toBe("cancelled_by_platform");
  });

  it("does not double-dispatch adapter.accept across two service instances racing the same accept relay (R12-E)", async () => {
    const driverA = "drv-demo-001";
    const storedOrders = new Map<string, Record<string, unknown>>();

    const dbStub = {
      isEnabled: () => true,
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          const mirrorOrderId = String(params?.[0]);
          const jsonRecord = String(params?.[6]);
          const incoming = JSON.parse(jsonRecord) as Record<string, unknown>;
          const existing = storedOrders.get(mirrorOrderId);
          if (existing) {
            const existingEpoch = resolveEffectiveEpochInSqlStub(existing);
            const incomingEpoch = resolveEffectiveEpochInSqlStub(incoming);
            if (
              String(incoming.updatedAt ?? "") <
                String(existing.updatedAt ?? "") ||
              incomingEpoch < existingEpoch
            ) {
              return { rows: [], rowCount: 0 };
            }
            if (
              incoming.status === "broadcasted" &&
              existing.status === "broadcasted" &&
              incomingEpoch === existingEpoch &&
              existing.acceptRelayClaims &&
              typeof existing.acceptRelayClaims === "object" &&
              !Array.isArray(existing.acceptRelayClaims)
            ) {
              const incomingCandidates = Array.isArray(
                incoming.candidateDriverIds,
              )
                ? (incoming.candidateDriverIds as string[])
                : [];
              const incomingAudits = Array.isArray(incoming.driverActionAudits)
                ? (incoming.driverActionAudits as Array<{
                    action?: string;
                    driverId?: string;
                    offerEpoch?: unknown;
                  }>)
                : [];
              const violatesDispatchedClaim = Object.entries(
                existing.acceptRelayClaims as Record<
                  string,
                  { state?: string; offerEpoch?: unknown }
                >,
              ).some(
                ([claimDriverId, claimVal]) =>
                  claimVal &&
                  typeof claimVal === "object" &&
                  claimVal.state === "dispatched" &&
                  Number(claimVal.offerEpoch) === existingEpoch &&
                  (!incomingCandidates.includes(claimDriverId) ||
                    incomingAudits.some(
                      (audit) =>
                        audit?.action === "reject" &&
                        audit?.driverId === claimDriverId &&
                        Number(audit?.offerEpoch) === existingEpoch,
                    )),
              );
              if (violatesDispatchedClaim) {
                return { rows: [], rowCount: 0 };
              }
            }
            if (
              incoming.status !== "broadcasted" &&
              incomingEpoch === existingEpoch &&
              existing.acceptRelayClaims &&
              typeof existing.acceptRelayClaims === "object" &&
              !Array.isArray(existing.acceptRelayClaims)
            ) {
              const incomingClaims =
                incoming.acceptRelayClaims &&
                typeof incoming.acceptRelayClaims === "object" &&
                !Array.isArray(incoming.acceptRelayClaims)
                  ? (incoming.acceptRelayClaims as Record<
                      string,
                      {
                        state?: string;
                        offerEpoch?: unknown;
                        claimId?: unknown;
                      }
                    >)
                  : {};
              const dropsOrMutatesDispatchedClaim = Object.entries(
                existing.acceptRelayClaims as Record<
                  string,
                  {
                    state?: string;
                    offerEpoch?: unknown;
                    claimId?: unknown;
                  }
                >,
              ).some(([claimDriverId, claimVal]) => {
                if (
                  !claimVal ||
                  typeof claimVal !== "object" ||
                  claimVal.state !== "dispatched" ||
                  Number(claimVal.offerEpoch) !== existingEpoch
                ) {
                  return false;
                }
                const nextClaim = incomingClaims[claimDriverId];
                return (
                  !nextClaim ||
                  typeof nextClaim !== "object" ||
                  nextClaim.state !== "dispatched" ||
                  Number(nextClaim.offerEpoch) !== existingEpoch ||
                  (nextClaim.claimId ?? null) !== (claimVal.claimId ?? null)
                );
              });
              if (dropsOrMutatesDispatchedClaim) {
                return { rows: [], rowCount: 0 };
              }
            }
            if (
              incoming.status === "broadcasted" &&
              incomingEpoch === existingEpoch
            ) {
              if (
                existing.acceptRelayClaims &&
                typeof existing.acceptRelayClaims === "object" &&
                !Array.isArray(existing.acceptRelayClaims)
              ) {
                incoming.acceptRelayClaims = JSON.parse(
                  JSON.stringify(existing.acceptRelayClaims),
                );
              } else if (
                existing.acceptRelayClaims === undefined ||
                existing.acceptRelayClaims === null
              ) {
                delete incoming.acceptRelayClaims;
              }
            }
          }
          storedOrders.set(mirrorOrderId, incoming);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          return { rows: [], rowCount: 1 };
        }
        const handledOrderSql = handleForwardedOrderClaimAndReadbackQuery(
          sql,
          params,
          {
            get: (id) => storedOrders.get(id),
            set: (id, record) => {
              storedOrders.set(id, record);
            },
            values: () => storedOrders.values(),
          },
        );
        if (handledOrderSql) {
          return handledOrderSql;
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const forwarderRepository = new ForwarderRepository(dbStub as never);
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const createInstance = async () => {
      const sandboxAdapter = new SandboxAdapter();
      const origAccept = sandboxAdapter.accept.bind(sandboxAdapter);
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return { forwarderService, controller, acceptSpy, origAccept };
    };

    const writer = await createInstance();
    const ingested = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-cross-instance-dup-accept",
      },
      "req-r12e-ing",
    );
    await writer.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r12e-bcast-1",
    );

    // "warm": a second instance that hydrated after the broadcast, exactly
    // like a load balancer routing a retried same-request-id accept to a
    // different pod than the one that handled the first attempt.
    const warm = await createInstance();

    let releaseWriterAdapter!: () => void;
    const writerAdapterGate = new Promise<void>((resolve) => {
      releaseWriterAdapter = resolve;
    });
    let writerAdapterEntered!: () => void;
    const writerAdapterEnteredPromise = new Promise<void>((resolve) => {
      writerAdapterEntered = resolve;
    });
    writer.acceptSpy.mockImplementationOnce(async (input) => {
      writerAdapterEntered();
      await writerAdapterGate;
      return writer.origAccept(input);
    });

    const writerPromise = writer.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "same-request",
    );
    await writerAdapterEnteredPromise;

    // warm races the SAME request onto a different instance while writer's
    // own adapter call is still paused mid-flight.
    const warmPromise = warm.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "same-request",
    );
    // Give warm's call a chance to reach (and lose) the cross-instance claim
    // and start polling before releasing writer's adapter call.
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseWriterAdapter();

    const [writerResult, warmResult] = await Promise.all([
      writerPromise,
      warmPromise,
    ]);

    expect(writer.acceptSpy).toHaveBeenCalledTimes(1);
    expect(warm.acceptSpy).toHaveBeenCalledTimes(0);
    expect(writerResult.data.outcome).toBe("accept_pending");
    expect(warmResult.data.outcome).toBe("accept_pending");
    expect(writerResult.data.actionReceipt?.auditId).toBeTruthy();
    expect(warmResult.data.actionReceipt?.auditId).toBe(
      writerResult.data.actionReceipt?.auditId,
    );
  });

  // Shared by the R12-E round-20 tests below: a dbStub whose
  // `UPDATE ... acceptRelayClaim` handler mirrors the REAL repository's new
  // atomic WHERE clause (order status/offerEpoch/candidateDriverIds AND'd
  // together with the claim-ownership check), not just the claim's own
  // fields, so these tests exercise the actual hardened CAS semantics
  // rather than a looser approximation of them.
  function createR12EClaimRaceHarness() {
    const storedOrders = new Map<string, Record<string, unknown>>();
    const dbStub = {
      isEnabled: () => true,
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          const mirrorOrderId = String(params?.[0]);
          const jsonRecord = String(params?.[6]);
          const incoming = JSON.parse(jsonRecord) as Record<string, unknown>;
          const existing = storedOrders.get(mirrorOrderId);
          if (existing) {
            const existingEpoch = resolveEffectiveEpochInSqlStub(existing);
            const incomingEpoch = resolveEffectiveEpochInSqlStub(incoming);
            if (
              String(incoming.updatedAt ?? "") <
                String(existing.updatedAt ?? "") ||
              incomingEpoch < existingEpoch
            ) {
              return { rows: [], rowCount: 0 };
            }
            if (
              incoming.status === "broadcasted" &&
              existing.status === "broadcasted" &&
              incomingEpoch === existingEpoch &&
              existing.acceptRelayClaims &&
              typeof existing.acceptRelayClaims === "object" &&
              !Array.isArray(existing.acceptRelayClaims)
            ) {
              const incomingCandidates = Array.isArray(
                incoming.candidateDriverIds,
              )
                ? (incoming.candidateDriverIds as string[])
                : [];
              const incomingAudits = Array.isArray(incoming.driverActionAudits)
                ? (incoming.driverActionAudits as Array<{
                    action?: string;
                    driverId?: string;
                    offerEpoch?: unknown;
                  }>)
                : [];
              const violatesDispatchedClaim = Object.entries(
                existing.acceptRelayClaims as Record<
                  string,
                  { state?: string; offerEpoch?: unknown }
                >,
              ).some(
                ([claimDriverId, claimVal]) =>
                  claimVal &&
                  typeof claimVal === "object" &&
                  claimVal.state === "dispatched" &&
                  Number(claimVal.offerEpoch) === existingEpoch &&
                  (!incomingCandidates.includes(claimDriverId) ||
                    incomingAudits.some(
                      (audit) =>
                        audit?.action === "reject" &&
                        audit?.driverId === claimDriverId &&
                        Number(audit?.offerEpoch) === existingEpoch,
                    )),
              );
              if (violatesDispatchedClaim) {
                return { rows: [], rowCount: 0 };
              }
            }
            if (
              incoming.status !== "broadcasted" &&
              incomingEpoch === existingEpoch &&
              existing.acceptRelayClaims &&
              typeof existing.acceptRelayClaims === "object" &&
              !Array.isArray(existing.acceptRelayClaims)
            ) {
              const incomingClaims =
                incoming.acceptRelayClaims &&
                typeof incoming.acceptRelayClaims === "object" &&
                !Array.isArray(incoming.acceptRelayClaims)
                  ? (incoming.acceptRelayClaims as Record<
                      string,
                      {
                        state?: string;
                        offerEpoch?: unknown;
                        claimId?: unknown;
                      }
                    >)
                  : {};
              const dropsOrMutatesDispatchedClaim = Object.entries(
                existing.acceptRelayClaims as Record<
                  string,
                  {
                    state?: string;
                    offerEpoch?: unknown;
                    claimId?: unknown;
                  }
                >,
              ).some(([claimDriverId, claimVal]) => {
                if (
                  !claimVal ||
                  typeof claimVal !== "object" ||
                  claimVal.state !== "dispatched" ||
                  Number(claimVal.offerEpoch) !== existingEpoch
                ) {
                  return false;
                }
                const nextClaim = incomingClaims[claimDriverId];
                return (
                  !nextClaim ||
                  typeof nextClaim !== "object" ||
                  nextClaim.state !== "dispatched" ||
                  Number(nextClaim.offerEpoch) !== existingEpoch ||
                  (nextClaim.claimId ?? null) !== (claimVal.claimId ?? null)
                );
              });
              if (dropsOrMutatesDispatchedClaim) {
                return { rows: [], rowCount: 0 };
              }
            }
            if (
              incoming.status === "broadcasted" &&
              incomingEpoch === existingEpoch
            ) {
              if (
                existing.acceptRelayClaims &&
                typeof existing.acceptRelayClaims === "object" &&
                !Array.isArray(existing.acceptRelayClaims)
              ) {
                incoming.acceptRelayClaims = JSON.parse(
                  JSON.stringify(existing.acceptRelayClaims),
                );
              } else if (
                existing.acceptRelayClaims === undefined ||
                existing.acceptRelayClaims === null
              ) {
                delete incoming.acceptRelayClaims;
              }
            }
          }
          storedOrders.set(mirrorOrderId, incoming);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          return { rows: [], rowCount: 1 };
        }
        const handledOrderSql = handleForwardedOrderClaimAndReadbackQuery(
          sql,
          params,
          {
            get: (id) => storedOrders.get(id),
            set: (id, record) => {
              storedOrders.set(id, record);
            },
            values: () => storedOrders.values(),
          },
        );
        if (handledOrderSql) {
          return handledOrderSql;
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const forwarderRepository = new ForwarderRepository(dbStub as never);
    return { storedOrders, forwarderRepository };
  }

  // Pauses the FIRST `findOrderByIdentity` call that happens after
  // `claimAcceptRelay` has genuinely returned "acquired" -- i.e. exactly
  // the controllable wait point between "claim granted" and "adapter
  // actually dispatched" that the new pre-dispatch re-check introduces.
  // Call sites earlier in the same request (presence/suppression refreshes
  // that happen BEFORE the claim) and any later instance's own reads are
  // deliberately left unpaused (the `!paused` guard fires exactly once).
  function installPostClaimGate(forwarderRepository: ForwarderRepository) {
    let claimAcquired = false;
    let paused = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let pausedResolve!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      pausedResolve = resolve;
    });
    const origClaim =
      forwarderRepository.claimAcceptRelay.bind(forwarderRepository);
    vi.spyOn(forwarderRepository, "claimAcceptRelay").mockImplementation(
      async (input) => {
        const outcome = await origClaim(input);
        if (outcome === "acquired") {
          claimAcquired = true;
        }
        return outcome;
      },
    );
    const origFindByIdentity =
      forwarderRepository.findOrderByIdentity.bind(forwarderRepository);
    vi.spyOn(forwarderRepository, "findOrderByIdentity").mockImplementation(
      async (...args: Parameters<typeof origFindByIdentity>) => {
        if (claimAcquired && !paused) {
          paused = true;
          pausedResolve();
          await gate;
        }
        return origFindByIdentity(...args);
      },
    );
    return { pausedPromise, releaseGate };
  }

  it("rejects a stale accept claim once another instance has advanced the round between claim and dispatch, with zero adapter dispatch and the claim released (R12-E round-change)", async () => {
    const driverA = "drv-demo-001";
    const { storedOrders, forwarderRepository } = createR12EClaimRaceHarness();
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const createInstance = async () => {
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return { forwarderService, controller, acceptSpy };
    };

    const writer = await createInstance();
    const ingested = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-round-change-1",
      },
      "req-r12e-rc-ing",
    );
    await writer.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r12e-rc-bcast-1",
    );

    const advancer = await createInstance();
    const { pausedPromise, releaseGate } =
      installPostClaimGate(forwarderRepository);

    const acceptPromise = writer.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r12e-rc-accept-1",
    );
    await pausedPromise;

    // Advance the round out from under writer's already-granted claim on a
    // DIFFERENT instance while writer is paused right before it would have
    // dispatched to the adapter.
    await advancer.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r12e-rc-bcast-2",
    );
    releaseGate();

    await expect(acceptPromise).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(writer.acceptSpy).toHaveBeenCalledTimes(0);
    const persisted = storedOrders.get(ingested.mirrorOrderId) as {
      offerEpoch: number;
      status: string;
      acceptedDriverId: string | null;
    };
    expect(persisted.offerEpoch).toBe(2);
    expect(persisted.status).toBe("broadcasted");
    expect(persisted.acceptedDriverId).toBeNull();
  });

  it("rejects a stale accept claim once another instance removes the driver from candidates (same round) between claim and dispatch, with zero adapter dispatch (R12-E candidate-removed)", async () => {
    const driverA = "drv-demo-001";
    const { storedOrders, forwarderRepository } = createR12EClaimRaceHarness();
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const createInstance = async () => {
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return { forwarderService, controller, acceptSpy };
    };

    const writer = await createInstance();
    const ingested = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-candidate-removed-1",
      },
      "req-r12e-cr-ing",
    );
    // Two candidates so rejecting driverA alone cannot also flip the order
    // to a terminal status -- isolates the "candidate removed, same round"
    // condition from a status change.
    await writer.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, "drv-demo-002"] },
      "req-r12e-cr-bcast-1",
    );

    const remover = await createInstance();
    const { pausedPromise, releaseGate } =
      installPostClaimGate(forwarderRepository);

    const acceptPromise = writer.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r12e-cr-accept-1",
    );
    await pausedPromise;

    // A different instance processes driverA's own concurrent reject for
    // the SAME round while writer's accept is paused right before dispatch.
    await remover.controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r12e-cr-reject-1",
    );
    releaseGate();

    // Once driverA is no longer a candidate, their own task view is gone --
    // the same honesty guarantee `acceptForwardedOrder` already applies
    // when `relayDriverAccept` resolves without having actually bound
    // `acceptedDriverId` to this driver (see its post-relay re-read at
    // `forwarder.service.ts`'s `acceptForwardedOrder`).
    await expect(acceptPromise).rejects.toMatchObject({
      status: 404,
      code: "DRIVER_TASK_VIEW_NOT_FOUND",
    });
    expect(writer.acceptSpy).toHaveBeenCalledTimes(0);
    const persisted = storedOrders.get(ingested.mirrorOrderId) as {
      offerEpoch: number;
      candidateDriverIds: string[];
      acceptedDriverId: string | null;
    };
    expect(persisted.candidateDriverIds).not.toContain(driverA);
    expect(persisted.acceptedDriverId).toBeNull();
  });

  it("rejects an accept once a matching suppression is activated between claim and dispatch, releasing the claim with zero adapter dispatch (R12-E suppression)", async () => {
    const driverA = "drv-demo-001";
    const { forwarderRepository } = createR12EClaimRaceHarness();
    const auditNotificationService = new AuditNotificationService();
    let suppressionActive = false;
    const registryRepoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: vi.fn(async () =>
        suppressionActive
          ? [
              {
                source_incident_id: "inc-r12e-sup-1",
                driver_id: driverA,
                active: true,
                reason_code: "INCIDENT_SUPPRESSION",
                expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
                lifted_at: null,
                updated_at: new Date().toISOString(),
                record: {
                  suppressionId: "incident:inc-r12e-sup-1",
                  sourceIncidentId: "inc-r12e-sup-1",
                  driverId: driverA,
                  reasonCode: "INCIDENT_SUPPRESSION",
                  active: true,
                  platformCode: null,
                  serviceBucket: null,
                  expiresAt: new Date(
                    Date.now() + 30 * 60 * 1000,
                  ).toISOString(),
                  liftedAt: null,
                  updatedAt: new Date().toISOString(),
                },
              },
            ]
          : [],
      ),
    };
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      registryRepoStub as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
      forwarderRepository,
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-suppression-1",
      },
      "req-r12e-sup-ing",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r12e-sup-bcast-1",
    );

    const { pausedPromise, releaseGate } =
      installPostClaimGate(forwarderRepository);

    const acceptPromise = controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r12e-sup-accept-1",
    );
    await pausedPromise;

    // Activate the suppression while the accept is paused right before it
    // would have dispatched to the adapter.
    suppressionActive = true;
    releaseGate();

    await expect(acceptPromise).rejects.toMatchObject({
      status: 409,
      code: "MATCHING_SUPPRESSED",
    });
    expect(acceptSpy).toHaveBeenCalledTimes(0);

    // The released claim must not block a genuinely fresh claim attempt
    // for the SAME round+driver from succeeding once the suppression is
    // lifted again -- proves the claim was actually released, not merely
    // left to be recovered later by the staleness timeout.
    suppressionActive = false;
    const retryResult = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-r12e-sup-accept-retry",
    );
    expect(retryResult.data.outcome).toBe("accept_pending");
    expect(acceptSpy).toHaveBeenCalledTimes(1);
  });

  it("gives a valid first-call result to a genuinely cold instance (started before ingest) for accept, reject, and relay, with no warmup or retry (R12-E cold-instance)", async () => {
    const { forwarderRepository } = createR12EClaimRaceHarness();
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const createInstance = async () => {
      const sandboxAdapter = new SandboxAdapter();
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return { forwarderService, controller };
    };

    // Each cold instance is constructed (onModuleInit'd against an empty
    // backing store) BEFORE its order is ever ingested by the writer, so
    // the order is genuinely absent from its local cache -- not merely
    // "not yet acted on" the way a warm-but-never-called instance would be.
    const coldForAccept = await createInstance();
    const coldForReject = await createInstance();
    const coldForRelay = await createInstance();

    const writer = await createInstance();

    const acceptOrder = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-cold-accept-1",
      },
      "req-r12e-cold-accept-ing",
    );
    await writer.forwarderService.broadcastOrder(
      acceptOrder.mirrorOrderId,
      { candidateDriverIds: ["drv-demo-001"] },
      "req-r12e-cold-accept-bcast",
    );
    const acceptResult = await coldForAccept.controller.acceptForwardedOrder(
      acceptOrder.mirrorOrderId,
      driverIdentity("drv-demo-001"),
      {},
      "req-r12e-cold-accept-1",
    );
    expect(acceptResult.data.outcome).toBe("accept_pending");

    const rejectOrder = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-cold-reject-1",
      },
      "req-r12e-cold-reject-ing",
    );
    await writer.forwarderService.broadcastOrder(
      rejectOrder.mirrorOrderId,
      { candidateDriverIds: ["drv-demo-001"] },
      "req-r12e-cold-reject-bcast",
    );
    const rejectResult = await coldForReject.controller.rejectForwardedOrder(
      rejectOrder.mirrorOrderId,
      driverIdentity("drv-demo-001"),
      {},
      "req-r12e-cold-reject-1",
    );
    expect(rejectResult.data.outcome).toBe("rejected");

    const relayOrder = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-cold-relay-1",
      },
      "req-r12e-cold-relay-ing",
    );
    await writer.forwarderService.broadcastOrder(
      relayOrder.mirrorOrderId,
      { candidateDriverIds: ["drv-demo-001"] },
      "req-r12e-cold-relay-bcast",
    );
    const relayResult = await coldForRelay.controller.relayDriverAccept(
      relayOrder.mirrorOrderId,
      { driverId: "drv-demo-001" },
      "req-r12e-cold-relay-1",
    );
    // `relayDriverAccept`'s own response shape is `{status, acceptedDriverId}`,
    // not the `{outcome, ...}` envelope `acceptForwardedOrder`/
    // `rejectForwardedOrder` build via `buildForwardedDriverActionResponse`.
    expect(relayResult.data.status).toBe("accept_pending");
  });

  it("never fails open on zero-row CAS when readback finds no order, no claim, or an expired claim (R12-E fail-closed readback)", async () => {
    const driverA = "drv-demo-001";
    type ReadbackScenario = "missing_order" | "no_claim" | "expired_claim";

    const runScenario = async (scenario: ReadbackScenario) => {
      const storedOrders = new Map<string, Record<string, unknown>>();
      let forceZeroCasUpdate = false;

      const dbStub = {
        isEnabled: () => true,
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
            const mirrorOrderId = String(params?.[0]);
            const jsonRecord = String(params?.[6]);
            storedOrders.set(
              mirrorOrderId,
              JSON.parse(jsonRecord) as Record<string, unknown>,
            );
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
            return { rows: [], rowCount: 1 };
          }
          if (
            sql.includes("UPDATE ops.phase1_forwarded_orders") &&
            sql.includes("acceptRelayClaim")
          ) {
            if (forceZeroCasUpdate) {
              return { rows: [], rowCount: 0 };
            }
            return { rows: [], rowCount: 1 };
          }
          if (
            sql.includes("FROM ops.phase1_forwarded_orders") &&
            sql.includes("WHERE mirror_order_id")
          ) {
            if (scenario === "missing_order") {
              return { rows: [], rowCount: 0 };
            }
            const found = storedOrders.get(String(params?.[0]));
            if (!found) {
              return { rows: [], rowCount: 0 };
            }
            const clone = JSON.parse(JSON.stringify(found)) as Record<
              string,
              unknown
            >;
            if (scenario === "no_claim") {
              clone.acceptRelayClaim = null;
              clone.acceptRelayClaims = null;
            } else if (scenario === "expired_claim") {
              clone.acceptRelayClaims = {
                [driverA]: {
                  offerEpoch: Number(clone.offerEpoch ?? 1),
                  driverId: driverA,
                  requestId: "req-expired",
                  instanceId: "inst-expired",
                  claimId: "claim-expired",
                  claimedAt: new Date(Date.now() - 60_000).toISOString(),
                },
              };
            }
            return { rows: [{ record: clone }], rowCount: 1 };
          }
          if (
            sql.includes("FROM ops.phase1_forwarded_orders") &&
            sql.includes("WHERE platform_code")
          ) {
            const platformCode = String(params?.[0]);
            const externalOrderId = String(params?.[1]);
            const found = [...storedOrders.values()].find(
              (rec) =>
                (rec as { platformCode?: string; externalOrderId?: string })
                  .platformCode === platformCode &&
                (rec as { platformCode?: string; externalOrderId?: string })
                  .externalOrderId === externalOrderId,
            );
            return found
              ? {
                  rows: [{ record: JSON.parse(JSON.stringify(found)) }],
                  rowCount: 1,
                }
              : { rows: [], rowCount: 0 };
          }
          if (sql.includes("FROM ops.phase1_forwarded_orders")) {
            return {
              rows: [...storedOrders.values()].map((record) => ({
                record: JSON.parse(JSON.stringify(record)),
              })),
              rowCount: storedOrders.size,
            };
          }
          return { rows: [], rowCount: 0 };
        }),
      };

      const forwarderRepository = new ForwarderRepository(dbStub as never);
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );

      const ingested = await forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `r12e-fail-closed-${scenario}`,
        },
        `req-ing-${scenario}`,
      );
      await forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-bcast-${scenario}`,
      );

      forceZeroCasUpdate = true;
      const directClaimOutcome = await forwarderRepository.claimAcceptRelay({
        mirrorOrderId: ingested.mirrorOrderId,
        offerEpoch: 1,
        driverId: driverA,
        requestId: `req-direct-${scenario}`,
        instanceId: "inst-direct",
        claimId: `claim-direct-${scenario}`,
      });
      expect(directClaimOutcome).toBe("not_acquired");

      await expect(
        controller.acceptForwardedOrder(
          ingested.mirrorOrderId,
          driverIdentity(driverA),
          {},
          `req-ctrl-${scenario}`,
        ),
      ).rejects.toMatchObject({
        status: 502,
        code: "FORWARDER_ACCEPT_RELAY_FAILED",
      });
      expect(acceptSpy).toHaveBeenCalledTimes(0);
    };

    await runScenario("missing_order");
    await runScenario("no_claim");
    await runScenario("expired_claim");
  });

  it("blocks same-process (same instanceId) competing claim acquisition and prevents delayed old-holder release from clearing a newer claim (R12-E same-process & delayed-release)", async () => {
    const driverA = "drv-demo-001";
    const { storedOrders, forwarderRepository } = createR12EClaimRaceHarness();
    const capturedClaimSqls: string[] = [];
    const capturedReleaseSqls: string[] = [];
    const dbService = (
      forwarderRepository as unknown as {
        databaseService: {
          query: (sql: string, params?: unknown[]) => Promise<unknown>;
        };
      }
    ).databaseService;
    const origQuery = dbService.query;
    dbService.query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (
        sql.includes("UPDATE ops.phase1_forwarded_orders") &&
        sql.includes("#- ARRAY['acceptRelayClaims'")
      ) {
        capturedReleaseSqls.push(sql);
      } else if (
        sql.includes("UPDATE ops.phase1_forwarded_orders") &&
        sql.includes("acceptRelayClaims")
      ) {
        capturedClaimSqls.push(sql);
      }
      return origQuery(sql, params);
    });

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
      forwarderRepository,
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-same-proc-and-release",
      },
      "req-r12e-sp-ing",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r12e-sp-bcast",
    );

    const sameProcessInstanceId = (
      forwarderService as unknown as { instanceId: string }
    ).instanceId;

    // 1) Two competing claim acquisitions with the SAME instanceId must not re-enter.
    const claim1Input = {
      mirrorOrderId: ingested.mirrorOrderId,
      offerEpoch: 1,
      driverId: driverA,
      requestId: "req-same-proc-1",
      instanceId: sameProcessInstanceId,
      claimId: "claim-same-proc-1",
    };
    const claim2Input = {
      mirrorOrderId: ingested.mirrorOrderId,
      offerEpoch: 1,
      driverId: driverA,
      requestId: "req-same-proc-2",
      instanceId: sameProcessInstanceId,
      claimId: "claim-same-proc-2",
    };

    expect(await forwarderRepository.claimAcceptRelay(claim1Input)).toBe(
      "acquired",
    );
    expect(await forwarderRepository.claimAcceptRelay(claim2Input)).toBe(
      "held_by_other",
    );
    expect(capturedClaimSqls.length).toBeGreaterThanOrEqual(2);
    expect(capturedClaimSqls[0]).not.toContain("'instanceId') =");
    expect(
      (
        storedOrders.get(ingested.mirrorOrderId)?.acceptRelayClaims as Record<
          string,
          { claimId?: string }
        >
      )?.[driverA]?.claimId,
    ).toBe("claim-same-proc-1");

    // 2) While Claim #1 (same instanceId) is active, an incoming controller.acceptForwardedOrder
    //    from this same process must wait/adopt instead of re-entering and dispatching.
    //    Simulate Claim #1 finishing cleanly after 30ms.
    setTimeout(() => {
      const current = storedOrders.get(ingested.mirrorOrderId)!;
      current.status = "accept_pending";
      current.acceptedDriverId = driverA;
      current.updatedAt = new Date(Date.now() + 1000).toISOString();
      current.driverActionAudits = [
        {
          auditId: "aud-prior-same-proc",
          requestId: "req-same-proc-1",
          actionName: "relay_driver_accept",
          driverId: driverA,
          offerEpoch: 1,
          action: "accept",
          actorType: "ops_user",
          tenantId: null,
          createdAt: current.updatedAt,
        },
      ];
    }, 30);
    const adoptedRes = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "req-same-proc-competing",
    );
    expect(adoptedRes.data.outcome).toBe("accept_pending");
    expect(adoptedRes.data.actionReceipt?.auditId).toBe("aud-prior-same-proc");
    expect(acceptSpy).toHaveBeenCalledTimes(0);

    // 3) Delayed release from expired Claim #1 must NOT clear Claim #2 even when
    //    instanceId, offerEpoch, and driverId are all identical.
    const order2 = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r12e-delayed-release",
      },
      "req-r12e-dr-ing",
    );
    await forwarderService.broadcastOrder(
      order2.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r12e-dr-bcast",
    );
    const oldClaim = {
      mirrorOrderId: order2.mirrorOrderId,
      offerEpoch: 1,
      driverId: driverA,
      requestId: "req-dr-shared",
      instanceId: sameProcessInstanceId,
      claimId: "claim-old-1",
    };
    const newClaim = {
      mirrorOrderId: order2.mirrorOrderId,
      offerEpoch: 1,
      driverId: driverA,
      requestId: "req-dr-shared",
      instanceId: sameProcessInstanceId,
      claimId: "claim-new-2",
    };
    expect(await forwarderRepository.claimAcceptRelay(oldClaim)).toBe(
      "acquired",
    );
    // Expire Claim #1 on the stored row
    const row2 = storedOrders.get(order2.mirrorOrderId)!;
    (row2.acceptRelayClaims as Record<string, { claimedAt: string }>)[
      driverA
    ].claimedAt = new Date(Date.now() - 60_000).toISOString();

    expect(await forwarderRepository.claimAcceptRelay(newClaim)).toBe(
      "acquired",
    );

    // Delayed release from old holder
    await forwarderRepository.releaseAcceptRelayClaim(oldClaim);
    expect(capturedReleaseSqls[0]).toContain("'claimId') =");
    expect(
      (
        storedOrders.get(order2.mirrorOrderId)?.acceptRelayClaims as Record<
          string,
          { claimId?: string }
        >
      )?.[driverA]?.claimId,
    ).toBe("claim-new-2");

    // A 3rd competing caller still observes held_by_other (no double dispatch)
    expect(
      await forwarderRepository.claimAcceptRelay({
        ...newClaim,
        claimId: "claim-third-3",
      }),
    ).toBe("held_by_other");
  });

  it("re-verifies authoritative round, candidate eligibility, claim ownership, and suppression after the final suppression wait before adapter.accept (R12-E post-final-wait)", async () => {
    const driverA = "drv-demo-001";

    const setupPostFinalWaitHarness = async (externalOrderId: string) => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      let suppressionActive = false;
      let pauseNextSuppressionLoad = false;
      let suppressionPausedResolve!: () => void;
      const suppressionPausedPromise = new Promise<void>((resolve) => {
        suppressionPausedResolve = resolve;
      });
      let releaseSuppressionGate!: () => void;
      const suppressionGate = new Promise<void>((resolve) => {
        releaseSuppressionGate = resolve;
      });

      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: vi.fn(async () => {
          if (pauseNextSuppressionLoad) {
            pauseNextSuppressionLoad = false;
            suppressionPausedResolve();
            await suppressionGate;
          }
          if (!suppressionActive) return [];
          const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
          return [
            {
              source_incident_id: "inc-r12e-pfw-1",
              driver_id: driverA,
              active: true,
              reason_code: "INCIDENT_SUPPRESSION",
              expires_at: expiresAt,
              lifted_at: null,
              updated_at: new Date().toISOString(),
              record: {
                suppressionId: "incident:inc-r12e-pfw-1",
                sourceIncidentId: "inc-r12e-pfw-1",
                driverId: driverA,
                reasonCode: "INCIDENT_SUPPRESSION",
                active: true,
                platformCode: null,
                serviceBucket: null,
                expiresAt,
                liftedAt: null,
                updatedAt: new Date().toISOString(),
              },
            },
          ];
        }),
      };

      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        registryRepoStub as never,
      );

      const createInstance = async () => {
        const sandboxAdapter = new SandboxAdapter();
        const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
        );
        await forwarderService.onModuleInit();
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
        );
        return { forwarderService, controller, acceptSpy };
      };

      const writer = await createInstance();
      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId,
        },
        `req-ing-${externalOrderId}`,
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, "drv-demo-002"] },
        `req-bcast-${externalOrderId}`,
      );

      // Arm the post-claim suppression wait pause: only pause the suppression
      // load that occurs AFTER `claimAcceptRelay` has returned "acquired".
      const origClaim =
        forwarderRepository.claimAcceptRelay.bind(forwarderRepository);
      let armedOnce = false;
      vi.spyOn(forwarderRepository, "claimAcceptRelay").mockImplementation(
        async (input) => {
          const outcome = await origClaim(input);
          if (outcome === "acquired" && !armedOnce) {
            armedOnce = true;
            pauseNextSuppressionLoad = true;
          }
          return outcome;
        },
      );

      return {
        storedOrders,
        writer,
        createInstance,
        ingested,
        suppressionPausedPromise,
        releaseSuppressionGate,
        setSuppressionActive: (value: boolean) => {
          suppressionActive = value;
        },
      };
    };

    // Case A: Round advances during the final suppression wait -> 409 FORWARDED_OFFER_SUPERSEDED, 0 adapter calls
    {
      const h = await setupPostFinalWaitHarness("r12e-pfw-round");
      const peer = await h.createInstance();
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-pfw-round",
      );
      await h.suppressionPausedPromise;
      await peer.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, "drv-demo-002"] },
        "req-pfw-round-2",
      );
      h.releaseSuppressionGate();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
    }

    // Case B: Driver removed from candidates during the final suppression wait -> 404 DRIVER_TASK_VIEW_NOT_FOUND, 0 adapter calls
    {
      const h = await setupPostFinalWaitHarness("r12e-pfw-candidate");
      const peer = await h.createInstance();
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-pfw-candidate",
      );
      await h.suppressionPausedPromise;
      await peer.controller.rejectForwardedOrder(
        h.ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-pfw-candidate-reject",
      );
      h.releaseSuppressionGate();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
    }

    // Case C: Another holder acquires the claim during the final suppression wait -> 502, 0 adapter calls, 0 false release of new holder's claim
    {
      const h = await setupPostFinalWaitHarness("r12e-pfw-claim-lost");
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-pfw-claim-lost",
      );
      await h.suppressionPausedPromise;
      const stored = h.storedOrders.get(h.ingested.mirrorOrderId)!;
      stored.acceptRelayClaims = {
        ...((stored.acceptRelayClaims as Record<string, unknown>) ?? {}),
        [driverA]: {
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-new-holder",
          instanceId: "inst-new-holder",
          claimId: "claim-new-holder",
          claimedAt: new Date(Date.now() + 5000).toISOString(),
        },
      };
      h.releaseSuppressionGate();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 502,
        code: "FORWARDER_ACCEPT_RELAY_FAILED",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
      expect(
        (
          h.storedOrders.get(h.ingested.mirrorOrderId)
            ?.acceptRelayClaims as Record<string, { claimId?: string }>
        )?.[driverA]?.claimId,
      ).toBe("claim-new-holder");
    }

    // Case D: Suppression activates during the final suppression wait -> 409 MATCHING_SUPPRESSED, 0 adapter calls, clean release so retry succeeds
    {
      const h = await setupPostFinalWaitHarness("r12e-pfw-suppression");
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-pfw-sup",
      );
      await h.suppressionPausedPromise;
      h.setSuppressionActive(true);
      h.releaseSuppressionGate();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);

      h.setSuppressionActive(false);
      const retry = await h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        driverIdentity(driverA),
        {},
        "req-pfw-sup-retry",
      );
      expect(retry.data.outcome).toBe("accept_pending");
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(1);
    }
  });

  it("re-checks full-scope matching suppressions after the final presence lookup in relayDriverAccept and broadcastOrder while keeping distinct serviceBucket orders eligible (R11-B)", async () => {
    const driverId = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverId),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const createPresenceAndForwarderHarness = async (options?: {
      suppressionBucket?: string;
    }) => {
      const suppressionBucket = options?.suppressionBucket ?? "standard_taxi";
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      const nowIso = new Date().toISOString();
      const storedPresenceRow = {
        driver_id: driverId,
        platform_code: "forwarder_sandbox",
        account_id: "sbx-acc-r11b-1",
        online_status: "online",
        eligibility: "eligible",
        token_expires_at: validExpiry,
        reauth_required: false,
        last_online_at: nowIso,
        last_offline_at: null,
        last_heartbeat_at: nowIso,
        updated_at: nowIso,
        record: {
          _bindingEpoch: "epoch-r11b-1",
          _rowVersion: 1,
        },
      };
      let suppressionActive = false;
      let listByDriverCount = 0;
      let onThirdListByDriver: (() => Promise<void>) | null = null;
      let onListByDriverHook: ((callIndex: number) => Promise<void>) | null =
        null;

      const buildSuppressionRow = () => {
        if (!suppressionActive) return [];
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        return [
          {
            source_incident_id: "inc-r11b-1",
            driver_id: driverId,
            active: true,
            reason_code: "INCIDENT_SUPPRESSION",
            expires_at: expiresAt,
            lifted_at: null,
            updated_at: nowIso,
            record: {
              suppressionId: "incident:inc-r11b-1",
              sourceIncidentId: "inc-r11b-1",
              driverId,
              reasonCode: "INCIDENT_SUPPRESSION",
              active: true,
              platformCode: "forwarder_sandbox",
              serviceBucket: suppressionBucket,
              expiresAt,
              liftedAt: null,
              updatedAt: nowIso,
            },
          },
        ];
      };

      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: vi.fn(async () =>
          buildSuppressionRow(),
        ),
      };
      const presenceDbStub = {
        isEnabled: () => true,
        query: vi.fn(async (sql: string) => {
          if (sql.includes("FROM ops.phase1_platform_presence")) {
            listByDriverCount += 1;
            const callIndex = listByDriverCount;
            if (onListByDriverHook) {
              await onListByDriverHook(callIndex);
            }
            if (callIndex === 3 && onThirdListByDriver) {
              await onThirdListByDriver();
            }
            return { rows: [storedPresenceRow], rowCount: 1 };
          }
          if (sql.includes("SELECT EXISTS")) {
            // Mirror PlatformPresenceRepository.hasActiveIncidentHold:
            // note when target omits serviceBucket, platform-only check returns held=true even if bucket differs.
            const rows = buildSuppressionRow();
            return { rows: [{ held: rows.length > 0 }], rowCount: 1 };
          }
          if (sql.includes("FROM ops.phase1_driver_matching_suppressions")) {
            const rows = buildSuppressionRow();
            return { rows, rowCount: rows.length };
          }
          return { rows: [], rowCount: 0 };
        }),
      };

      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        registryRepoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sandboxAdapter = new SandboxAdapter();
      const adapterAcceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        undefined,
        undefined,
        vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceRepo = new PlatformPresenceRepository(
        presenceDbStub as never,
      );
      const listByDriverSpy = vi.spyOn(presenceRepo, "listByDriver");
      const presenceService = new PlatformPresenceService(
        presenceRepo,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      // Use the 3-argument ForwarderController (presence resolved via registerPlatformPresenceProvider)
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
      );
      return {
        regulatoryRegistryService,
        forwarderService,
        presenceService,
        controller,
        adapterAcceptSpy,
        listByDriverSpy,
        activateSuppression: () => {
          suppressionActive = true;
        },
        resetListByDriverCount: () => {
          listByDriverCount = 0;
        },
        setThirdListByDriverHook: (fn: (() => Promise<void>) | null) => {
          onThirdListByDriver = fn;
        },
        setListByDriverHook: (
          fn: ((callIndex: number) => Promise<void>) | null,
        ) => {
          onListByDriverHook = fn;
        },
      };
    };

    // 1) Same-scope suppression activated during the 3rd listByDriver (inside relayDriverAccept) must abort with 409 MATCHING_SUPPRESSED and 0 adapter.accept calls.
    {
      const h = await createPresenceAndForwarderHarness({
        suppressionBucket: "standard_taxi",
      });
      const order = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r11b-accept-race-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r11b-ing-1",
      );
      await h.forwarderService.broadcastOrder(
        order.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r11b-bcast-1",
      );

      h.resetListByDriverCount();
      let confirmedSuppressedBeforeRelay = false;
      h.setThirdListByDriverHook(async () => {
        h.activateSuppression();
        await h.regulatoryRegistryService.prepareMatchingSuppressions(driverId);
        expect(
          h.regulatoryRegistryService.hasActiveMatchingSuppression(
            driverId,
            Date.now(),
            {
              platformCode: "forwarder_sandbox",
              serviceBucket: "standard_taxi",
              failClosedOnUnknownScope: true,
            },
          ),
        ).toBe(true);
        expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
        confirmedSuppressedBeforeRelay = true;
      });

      await expect(
        h.controller.acceptForwardedOrder(
          order.mirrorOrderId,
          readWriteIdentity,
          {},
          "req-r11b-acc-race-1",
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });
      expect(confirmedSuppressedBeforeRelay).toBe(true);
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(0);
    }

    // 2) Same-scope suppression activated during broadcastOrder's async presence check must exclude the driver from broadcastOrder.
    {
      const h = await createPresenceAndForwarderHarness({
        suppressionBucket: "standard_taxi",
      });
      const order = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r11b-bcast-race-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r11b-ing-2",
      );
      h.resetListByDriverCount();
      h.setListByDriverHook(async (callIndex) => {
        if (callIndex === 1) {
          h.activateSuppression();
        }
      });
      await expect(
        h.forwarderService.broadcastOrder(
          order.mirrorOrderId,
          { candidateDriverIds: [driverId] },
          "req-r11b-bcast-race-1",
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
    }

    // 3) Positive control: active suppression on a DIFFERENT serviceBucket (business_dispatch) must NOT block standard_taxi broadcast or accept.
    {
      const h = await createPresenceAndForwarderHarness({
        suppressionBucket: "business_dispatch",
      });
      h.activateSuppression();
      const order = await h.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r11b-other-bucket-ok-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r11b-ing-3",
      );
      await h.forwarderService.broadcastOrder(
        order.mirrorOrderId,
        { candidateDriverIds: [driverId] },
        "req-r11b-bcast-3",
      );
      const accepted = await h.controller.acceptForwardedOrder(
        order.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r11b-acc-3",
      );
      expect(accepted.data.outcome).toBe("accept_pending");
      expect(accepted.data.actionReceipt?.status).toBe("accepted");
      expect(h.adapterAcceptSpy).toHaveBeenCalledTimes(1);
    }
  });

  it("prevents a stale ForwarderService instance from regressing offerEpoch or driverActionAudits on syncNativeStatus/broadcast and avoids cross-round audit collision after reload (R11-C)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const storedOrders = new Map<string, { updatedAt: string; raw: string }>();
    const storedHealth = new Map<string, string>();

    const resolveEffectiveEpoch = (record: Partial<ForwardedOrderRecord>) => {
      const explicit =
        typeof record.offerEpoch === "number" &&
        Number.isInteger(record.offerEpoch) &&
        record.offerEpoch >= 0
          ? record.offerEpoch
          : 0;
      const maxAudit = (record.driverActionAudits ?? []).reduce(
        (max, entry) => {
          if (
            entry &&
            typeof entry.offerEpoch === "number" &&
            Number.isInteger(entry.offerEpoch) &&
            entry.offerEpoch >= 0
          ) {
            return Math.max(max, entry.offerEpoch);
          }
          return max;
        },
        0,
      );
      const statusFloor = record.status !== "received" ? 1 : 0;
      return Math.max(explicit, maxAudit, statusFloor);
    };

    const canApplyMonotonicUpsert = (
      existingRaw: string | undefined,
      incomingUpdatedAt: string,
      incomingRecord: Partial<ForwardedOrderRecord>,
    ) => {
      if (!existingRaw) return true;
      const existing = JSON.parse(existingRaw) as Partial<ForwardedOrderRecord>;
      if (!(incomingUpdatedAt >= String(existing.updatedAt ?? ""))) {
        return false;
      }
      if (
        resolveEffectiveEpoch(incomingRecord) < resolveEffectiveEpoch(existing)
      ) {
        return false;
      }
      const existingHasNumericEpoch =
        typeof existing.offerEpoch === "number" &&
        Number.isInteger(existing.offerEpoch) &&
        existing.offerEpoch >= 0;
      const incomingHasNumericEpoch =
        typeof incomingRecord.offerEpoch === "number" &&
        Number.isInteger(incomingRecord.offerEpoch) &&
        incomingRecord.offerEpoch >= 0;
      if (existingHasNumericEpoch && !incomingHasNumericEpoch) {
        return false;
      }
      if (
        incomingHasNumericEpoch &&
        (incomingRecord.offerEpoch as number) < resolveEffectiveEpoch(existing)
      ) {
        return false;
      }
      const existingAudits: ForwardedOrderDriverActionAuditBinding[] =
        Array.isArray(existing.driverActionAudits)
          ? existing.driverActionAudits
          : [];
      const incomingAudits: ForwardedOrderDriverActionAuditBinding[] =
        Array.isArray(incomingRecord.driverActionAudits)
          ? incomingRecord.driverActionAudits
          : [];
      for (const ex of existingAudits) {
        if (
          !ex ||
          typeof ex.offerEpoch !== "number" ||
          !Number.isInteger(ex.offerEpoch) ||
          ex.offerEpoch < 0 ||
          !ex.driverId ||
          !ex.action
        ) {
          continue;
        }
        const hasExactMatch = incomingAudits.some(
          (inc) =>
            inc &&
            inc.offerEpoch === ex.offerEpoch &&
            inc.driverId === ex.driverId &&
            inc.action === ex.action &&
            inc.auditId === ex.auditId &&
            inc.requestId === ex.requestId &&
            inc.actionName === ex.actionName,
        );
        const hasConflict = incomingAudits.some(
          (inc) =>
            inc &&
            inc.offerEpoch === ex.offerEpoch &&
            inc.driverId === ex.driverId &&
            inc.action === ex.action &&
            (inc.auditId !== ex.auditId ||
              inc.requestId !== ex.requestId ||
              inc.actionName !== ex.actionName),
        );
        if (!hasExactMatch || hasConflict) {
          return false;
        }
      }
      return true;
    };

    const dbStub = {
      isEnabled: () => true,
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          const mirrorOrderId = String(params?.[0]);
          const updatedAt = String(params?.[5]);
          const jsonRecord = String(params?.[6]);
          const incomingRecord = JSON.parse(
            jsonRecord,
          ) as Partial<ForwardedOrderRecord>;
          const existing = storedOrders.get(mirrorOrderId);
          // Mirror ForwarderRepository's 3-part monotonicity SQL guard
          if (
            !canApplyMonotonicUpsert(existing?.raw, updatedAt, incomingRecord)
          ) {
            return { rows: [], rowCount: 0 };
          }
          storedOrders.set(mirrorOrderId, { updatedAt, raw: jsonRecord });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          const platformCode = String(params?.[0]);
          const jsonRecord = String(params?.[3]);
          storedHealth.set(platformCode, jsonRecord);
          return { rows: [], rowCount: 1 };
        }
        const handledOrderSql = handleForwardedOrderClaimAndReadbackQuery(
          sql,
          params,
          {
            get: (id) => {
              const entry = storedOrders.get(id);
              return entry
                ? (JSON.parse(entry.raw) as Record<string, unknown>)
                : undefined;
            },
            set: (id, record) => {
              const existing = storedOrders.get(id);
              storedOrders.set(id, {
                updatedAt:
                  typeof record.updatedAt === "string"
                    ? record.updatedAt
                    : (existing?.updatedAt ?? new Date().toISOString()),
                raw: JSON.stringify(record),
              });
            },
            values: () =>
              [...storedOrders.values()].map(
                (entry) => JSON.parse(entry.raw) as Record<string, unknown>,
              ),
          },
        );
        if (handledOrderSql) {
          return handledOrderSql;
        }
        if (sql.includes("FROM ops.phase1_adapter_health")) {
          return {
            rows: [...storedHealth.values()].map((raw) => ({
              record: JSON.parse(raw),
            })),
            rowCount: storedHealth.size,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const forwarderRepository = new ForwarderRepository(dbStub as never);
    const sharedAuditService = new AuditNotificationService();
    const repoStub = {
      isEnabled: () => true,
      loadDriverMatchingSuppressions: async () => [],
    };
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      sharedAuditService,
      new DriverProfileService(sharedAuditService),
      repoStub as never,
    );

    const createInstance = async (
      auditService: AuditNotificationService = sharedAuditService,
    ) => {
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const controller = new ForwarderController(
        forwarderService,
        auditService,
        regulatoryRegistryService,
      );
      return { forwarderService, controller, acceptSpy };
    };

    // Round 1 on inst1: driverA accepts with "same-request"
    const inst1 = await createInstance();
    const ingested = await inst1.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r11c-multi-inst-001",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r11c-ing",
    );
    await inst1.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r11c-bcast-1",
    );
    const round1Accept = await inst1.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "same-request",
    );
    const round1AuditId = round1Accept.data.actionReceipt!.auditId;

    // Both inst2 and instEmptyAudit load Round 1 state via onModuleInit
    const inst2 = await createInstance(sharedAuditService);
    const instEmptyAudit = await createInstance(new AuditNotificationService());

    // Advance inst2 to Round 2 and accept with colliding "same-request"
    await inst2.forwarderService.syncNativeStatus(
      ingested.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r11c-lost-r2",
    );
    await inst2.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r11c-bcast-2",
    );
    const round2Accept = await inst2.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "same-request",
    );
    const round2AuditId = round2Accept.data.actionReceipt!.auditId;
    expect(round2AuditId).not.toBe(round1AuditId);

    // Stale instEmptyAudit (still holding Round 1 in memory) calls syncNativeStatus(lost_race)
    await instEmptyAudit.forwarderService.syncNativeStatus(
      ingested.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r11c-stale-sync",
    );

    const durableAfterStaleSync = JSON.parse(
      storedOrders.get(ingested.mirrorOrderId)!.raw,
    );
    expect(durableAfterStaleSync.offerEpoch).toBe(2);
    expect(
      durableAfterStaleSync.driverActionAudits?.some(
        (entry: { auditId: string; offerEpoch: number }) =>
          entry.auditId === round2AuditId && entry.offerEpoch === 2,
      ),
    ).toBe(true);

    // Fresh instance inst3 reloads from DB:
    // - Reading/retrying acceptForwardedOrder must surface Round 2's auditId (never Round 1's)
    // - Broadcasting Round 3 must increment offerEpoch to 3 (never back to 2)
    // - Round 3 accept with "same-request" must produce a distinct auditId
    const inst3 = await createInstance(new AuditNotificationService());
    const retryOnInst3 = await inst3.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "retry-r11c-inst3",
    );
    expect(retryOnInst3.data.outcome).toBe("lost_race");
    expect(retryOnInst3.data.actionReceipt?.auditId).toBe(round2AuditId);

    await inst3.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r11c-bcast-3",
    );
    const durableAfterBcast3 = JSON.parse(
      storedOrders.get(ingested.mirrorOrderId)!.raw,
    );
    expect(durableAfterBcast3.offerEpoch).toBe(3);

    const round3Accept = await inst3.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverA),
      {},
      "same-request",
    );
    const round3AuditId = round3Accept.data.actionReceipt!.auditId;
    expect(round3AuditId).not.toBe(round1AuditId);
    expect(round3AuditId).not.toBe(round2AuditId);
    expect(inst3.acceptSpy).toHaveBeenCalledTimes(1);

    // Same-round coalescing after reload still sends 1 adapter.accept and shares auditId
    const inst4 = await createInstance(sharedAuditService);
    await inst4.forwarderService.syncNativeStatus(
      ingested.mirrorOrderId,
      { nativeStatus: "lost_race" },
      "req-r11c-lost-r4",
    );
    await inst4.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA, driverB] },
      "req-r11c-bcast-4",
    );
    let releaseCoal!: () => void;
    const coalGate = new Promise<void>((resolve) => {
      releaseCoal = resolve;
    });
    let enteredCoal!: () => void;
    const enteredCoalPromise = new Promise<void>((resolve) => {
      enteredCoal = resolve;
    });
    const inst5 = await createInstance(sharedAuditService);
    inst5.acceptSpy.mockImplementationOnce(async () => {
      enteredCoal();
      await coalGate;
      return {
        acknowledged: true,
        platformCode: "forwarder_sandbox",
        externalOrderId: "r11c-multi-inst-001",
        detail: "ok",
      };
    });
    const coalP1 = inst5.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r11c-coal-1",
    );
    await enteredCoalPromise;
    const coalP2 = inst5.controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      driverIdentity(driverB),
      {},
      "req-r11c-coal-2",
    );
    releaseCoal();
    const [coalR1, coalR2] = await Promise.all([coalP1, coalP2]);
    expect(inst5.acceptSpy).toHaveBeenCalledTimes(1);
    expect(coalR1.data.actionReceipt?.auditId).toBeDefined();
    expect(coalR2.data.actionReceipt?.auditId).toBe(
      coalR1.data.actionReceipt?.auditId,
    );
    expect(coalR2.data.actionReceipt?.requestId).toBe("req-r11c-coal-1");

    // Explicit offerEpoch regression (2 -> 1) MUST be rejected even when driverActionAudits still carries epoch-2 audit
    const round4Stored = JSON.parse(
      storedOrders.get(ingested.mirrorOrderId)!.raw,
    ) as ForwardedOrderRecord;
    await expect(
      forwarderRepository.persistChanges({
        forwardedOrders: [
          {
            ...round4Stored,
            offerEpoch: 1,
            updatedAt: "2099-01-01T00:00:00.000Z",
          },
        ],
      }),
    ).rejects.toThrow(/did not apply/);
    const afterExplicitRegression = JSON.parse(
      storedOrders.get(ingested.mirrorOrderId)!.raw,
    ) as ForwardedOrderRecord;
    expect(afterExplicitRegression.offerEpoch).toBe(round4Stored.offerEpoch);
  });

  it("emits SQL monotonicity guards in ForwarderRepository and fails honestly on zero-row concurrent epoch races across sync, broadcast, reject, and accept (R11-C)", async () => {
    const capturedSqls: string[] = [];
    const zeroRowAfterFirst = { enabled: false };
    const storedOrders = new Map<string, Record<string, unknown>>();
    const dbMock = {
      isEnabled: () => true,
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        capturedSqls.push(sql);
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          if (zeroRowAfterFirst.enabled) {
            return { rows: [], rowCount: 0 };
          }
          const mirrorOrderId = String(params?.[0]);
          const jsonRecord = String(params?.[6]);
          storedOrders.set(
            mirrorOrderId,
            JSON.parse(jsonRecord) as Record<string, unknown>,
          );
          return { rows: [], rowCount: 1 };
        }
        const handledOrderSql = handleForwardedOrderClaimAndReadbackQuery(
          sql,
          params,
          {
            get: (id) => storedOrders.get(id),
            set: (id, record) => {
              storedOrders.set(id, record);
            },
            values: () => storedOrders.values(),
          },
        );
        if (handledOrderSql) {
          return handledOrderSql;
        }
        return { rows: [], rowCount: 1 };
      }),
    };
    const repo = new ForwarderRepository(dbMock as never);
    const audit = new AuditNotificationService();
    const registry = new RegulatoryRegistryService(
      undefined,
      audit,
      new DriverProfileService(audit),
    );
    const svc = new ForwarderService(
      registry,
      audit,
      [new SandboxAdapter()],
      repo,
    );
    await svc.onModuleInit();

    const order = await svc.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r11c-sql-guard-001",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r11c-sql-ing",
    );
    await svc.broadcastOrder(
      order.mirrorOrderId,
      { candidateDriverIds: ["drv-demo-001"] },
      "req-r11c-sql-bcast",
    );

    const insertSql = capturedSqls.find((sql) =>
      sql.includes("INSERT INTO ops.phase1_forwarded_orders"),
    );
    expect(insertSql).toBeDefined();
    expect(insertSql).toContain(
      "EXCLUDED.updated_at >= ops.phase1_forwarded_orders.updated_at",
    );
    expect(insertSql).toContain("offerEpoch");
    expect(insertSql).toContain(
      "(EXCLUDED.record->>'offerEpoch')::bigint >= GREATEST",
    );
    expect(insertSql).toContain("driverActionAudits");
    expect(insertSql).toContain("IS DISTINCT FROM");

    zeroRowAfterFirst.enabled = true;

    await expect(
      svc.syncNativeStatus(
        order.mirrorOrderId,
        { nativeStatus: "lost_race" },
        "req-r11c-sql-race-sync",
      ),
    ).rejects.toMatchObject({
      status: 502,
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
      response: { error: { details: { persisted: false } } },
    });

    // Clear uncertain marker in memory by simulating a non-uncertain broadcasted draft write rejection
    const svc2 = new ForwarderService(
      registry,
      audit,
      [new SandboxAdapter()],
      repo,
    );
    await svc2.onModuleInit();
    zeroRowAfterFirst.enabled = false;
    const order2 = await svc2.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r11c-sql-guard-002",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r11c-sql-ing-2",
    );
    zeroRowAfterFirst.enabled = true;
    await expect(
      svc2.broadcastOrder(
        order2.mirrorOrderId,
        { candidateDriverIds: ["drv-demo-001"] },
        "req-r11c-sql-race-bcast",
      ),
    ).rejects.toMatchObject({
      status: 502,
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
      response: { error: { details: { persisted: false } } },
    });

    const svc3 = new ForwarderService(
      registry,
      audit,
      [new SandboxAdapter()],
      repo,
    );
    await svc3.onModuleInit();
    zeroRowAfterFirst.enabled = false;
    const order3 = await svc3.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r11c-sql-guard-003",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r11c-sql-ing-3",
    );
    await svc3.broadcastOrder(
      order3.mirrorOrderId,
      { candidateDriverIds: ["drv-demo-001"] },
      "req-r11c-sql-bcast-3",
    );
    zeroRowAfterFirst.enabled = true;
    await expect(
      svc3.rejectForwardedOrder(
        order3.mirrorOrderId,
        "drv-demo-001",
        "busy",
        "req-r11c-sql-race-rej",
      ),
    ).rejects.toMatchObject({
      status: 502,
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
      response: { error: { details: { persisted: false } } },
    });

    const svc4 = new ForwarderService(
      registry,
      audit,
      [new SandboxAdapter()],
      repo,
    );
    await svc4.onModuleInit();
    zeroRowAfterFirst.enabled = false;
    const order4 = await svc4.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r11c-sql-guard-004",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "business_dispatch",
        },
      },
      "req-r11c-sql-ing-4",
    );
    await svc4.broadcastOrder(
      order4.mirrorOrderId,
      { candidateDriverIds: ["drv-demo-001"] },
      "req-r11c-sql-bcast-4",
    );
    zeroRowAfterFirst.enabled = true;
    await expect(
      svc4.acceptForwardedOrder(
        order4.mirrorOrderId,
        "drv-demo-001",
        "req-r11c-sql-race-acc",
      ),
    ).rejects.toMatchObject({
      status: 502,
      code: "FORWARDER_PERSISTENCE_ACK_UNCERTAIN",
      response: { error: { details: { persisted: false } } },
    });
  });

  it("wires PlatformPresenceService -> ForwarderService across CommonJS circular imports via Nest forwardRef", async () => {
    const selfDeps =
      (Reflect.getMetadata(
        SELF_DECLARED_DEPS_METADATA,
        PlatformPresenceService,
      ) as Array<{ index: number; param: unknown }> | undefined) ?? [];
    const forwarderDep = selfDeps.find((dep) => dep.index === 1);
    expect(forwarderDep).toBeDefined();
    expect(
      typeof (forwarderDep?.param as { forwardRef?: unknown })?.forwardRef,
    ).toBe("function");
    expect(
      (forwarderDep?.param as { forwardRef: () => unknown }).forwardRef(),
    ).toBe(ForwarderService);

    const moduleImports =
      (Reflect.getMetadata(MODULE_METADATA.IMPORTS, PlatformPresenceModule) as
        | unknown[]
        | undefined) ?? [];
    const forwardRefModuleImport = moduleImports.find(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { forwardRef?: unknown }).forwardRef === "function",
    ) as { forwardRef: () => unknown } | undefined;
    expect(forwardRefModuleImport).toBeDefined();
    expect(forwardRefModuleImport?.forwardRef()).toBe(ForwarderModule);

    const audit = new AuditNotificationService();
    const registry = new RegulatoryRegistryService(
      undefined,
      audit,
      new DriverProfileService(audit),
    );
    const sandbox = new SandboxAdapter();
    const leaveService = new DriverLeaveService(new DriverLeaveRepository());
    const presenceRepo = new PlatformPresenceRepository();

    const prevPresenceParamTypes = Reflect.getMetadata(
      "design:paramtypes",
      PlatformPresenceService,
    );
    const prevForwarderParamTypes = Reflect.getMetadata(
      "design:paramtypes",
      ForwarderService,
    );

    try {
      // Simulate CommonJS circular import evaluation where ForwarderService
      // is undefined at PlatformPresenceService decoration time.
      Reflect.defineMetadata(
        "design:paramtypes",
        [
          PlatformPresenceRepository,
          undefined,
          DriverLeaveService,
          SandboxAdapter,
          Object,
        ],
        PlatformPresenceService,
      );
      Reflect.defineMetadata(
        "design:paramtypes",
        [
          RegulatoryRegistryService,
          AuditNotificationService,
          Array,
          Object,
          Object,
          Object,
          Object,
        ],
        ForwarderService,
      );

      const resolvedForwarder = await (async () => {
        @Module({
          providers: [
            { provide: RegulatoryRegistryService, useValue: registry },
            { provide: AuditNotificationService, useValue: audit },
            { provide: SandboxAdapter, useValue: sandbox },
            { provide: FORWARDER_ADAPTERS, useValue: [sandbox] },
            { provide: DriverLeaveService, useValue: leaveService },
            { provide: PlatformPresenceRepository, useValue: presenceRepo },
            {
              provide: PLATFORM_PRESENCE_SELF_SERVICE_CONFIG,
              useValue: undefined,
            },
            PlatformPresenceService,
            ForwarderService,
          ],
        })
        class CircularDiTestModule {}

        const app = await NestFactory.createApplicationContext(
          CircularDiTestModule,
          { logger: false },
        );
        try {
          const forwarder = app.get(ForwarderService);
          const presence = app.get(PlatformPresenceService);
          expect(presence).toBeInstanceOf(PlatformPresenceService);
          expect(forwarder.hasPlatformPresenceAuthority()).toBe(true);

          const ingested = await forwarder.ingestExternalOrder(
            {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
              externalOrderId: "di-circular-r11a-001",
              payload: {
                ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
                serviceBucket: "standard_taxi",
              },
            },
            "req-di-ing-1",
          );

          // Unbound drv-demo-001 must fail broadcast until bound + online.
          await expect(
            forwarder.broadcastOrder(
              ingested.mirrorOrderId,
              { candidateDriverIds: ["drv-demo-001"] },
              "req-di-bcast-unbound",
            ),
          ).rejects.toMatchObject({
            status: 400,
            code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
          });

          const bound = await presence.bindAccount(
            "drv-demo-001",
            "forwarder_sandbox",
            "sbx-di-acc-001",
            { enforceDriverSelfService: true },
          );
          await presence.setOnline(
            "drv-demo-001",
            "forwarder_sandbox",
            undefined,
            {
              expectedAccountId: bound.accountId,
              expectedBindingEpoch: bound.bindingEpoch,
              enforceDriverSelfService: true,
            },
          );

          const broadcasted = await forwarder.broadcastOrder(
            ingested.mirrorOrderId,
            { candidateDriverIds: ["drv-demo-001"] },
            "req-di-bcast-bound",
          );
          expect(broadcasted.status).toBe("broadcasted");
          expect(broadcasted.candidateDriverIds).toEqual(["drv-demo-001"]);
          return forwarder;
        } finally {
          await app.close();
        }
      })();
      expect(resolvedForwarder).toBeInstanceOf(ForwarderService);
    } finally {
      if (prevPresenceParamTypes === undefined) {
        Reflect.deleteMetadata("design:paramtypes", PlatformPresenceService);
      } else {
        Reflect.defineMetadata(
          "design:paramtypes",
          prevPresenceParamTypes,
          PlatformPresenceService,
        );
      }
      if (prevForwarderParamTypes === undefined) {
        Reflect.deleteMetadata("design:paramtypes", ForwarderService);
      } else {
        Reflect.defineMetadata(
          "design:paramtypes",
          prevForwarderParamTypes,
          ForwarderService,
        );
      }
    }
  });

  it("blocks acceptForwardedOrder and relayDriverAccept with 409 MATCHING_SUPPRESSED and releases claim when same-scope suppression activates at the start of the final post-claim findOrderByMirrorId (R14-H)", async () => {
    const driverA = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const setupHHarness = async (options: {
      externalOrderId: string;
      suppressionBucket: "standard_taxi" | "business_dispatch";
    }) => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      let suppressionActive = false;
      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: vi.fn(async () => {
          if (!suppressionActive) return [];
          const nowIso = new Date().toISOString();
          const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
          return [
            {
              source_incident_id: `inc-r14h-${options.externalOrderId}`,
              driver_id: driverA,
              active: true,
              reason_code: "INCIDENT_SUPPRESSION",
              expires_at: expiresAt,
              lifted_at: null,
              updated_at: nowIso,
              record: {
                suppressionId: `incident:inc-r14h-${options.externalOrderId}`,
                sourceIncidentId: `inc-r14h-${options.externalOrderId}`,
                driverId: driverA,
                reasonCode: "INCIDENT_SUPPRESSION",
                active: true,
                platformCode: "forwarder_sandbox",
                serviceBucket: options.suppressionBucket,
                expiresAt,
                liftedAt: null,
                updatedAt: nowIso,
              },
            },
          ];
        }),
      };

      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        registryRepoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );

      const createInstance = async () => {
        const sandboxAdapter = new SandboxAdapter();
        const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
          undefined,
          vehicleEligibilityService,
        );
        await forwarderService.onModuleInit();
        const presenceService = new PlatformPresenceService(
          undefined,
          forwarderService,
          undefined,
          sandboxAdapter,
        );
        const presenceController = new PlatformPresenceController(
          presenceService,
          auditNotificationService,
        );
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
          presenceService,
        );
        return {
          forwarderService,
          presenceService,
          presenceController,
          controller,
          acceptSpy,
        };
      };

      const writer = await createInstance();
      const bound = await writer.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r14h-bind-${options.externalOrderId}`,
      );
      await writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r14h-on-${options.externalOrderId}`,
      );
      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: options.externalOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r14h-ing-${options.externalOrderId}`,
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r14h-bcast-${options.externalOrderId}`,
      );

      return {
        storedOrders,
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        writer,
        ingested,
        setSuppressionActive: (active: boolean) => {
          suppressionActive = active;
        },
      };
    };

    const armSuppressionOnFinalMirrorRead = (
      forwarderRepository: ForwarderRepository,
      activate: () => void,
    ) => {
      let claimAcquired = false;
      let fired = false;
      const origClaim =
        forwarderRepository.claimAcceptRelay.bind(forwarderRepository);
      vi.spyOn(forwarderRepository, "claimAcceptRelay").mockImplementation(
        async (input) => {
          const outcome = await origClaim(input);
          if (outcome === "acquired") {
            claimAcquired = true;
          }
          return outcome;
        },
      );
      const origFindByMirror =
        forwarderRepository.findOrderByMirrorId.bind(forwarderRepository);
      vi.spyOn(forwarderRepository, "findOrderByMirrorId").mockImplementation(
        async (mirrorOrderId) => {
          if (claimAcquired && !fired) {
            fired = true;
            activate();
          }
          return origFindByMirror(mirrorOrderId);
        },
      );
    };

    // 1) acceptForwardedOrder: same-scope suppression turns active at start of final findOrderByMirrorId
    {
      const h = await setupHHarness({
        externalOrderId: "r14h-accept-final-mirror",
        suppressionBucket: "standard_taxi",
      });
      armSuppressionOnFinalMirrorRead(h.forwarderRepository, () => {
        h.setSuppressionActive(true);
      });

      await expect(
        h.writer.controller.acceptForwardedOrder(
          h.ingested.mirrorOrderId,
          readWriteIdentity,
          {},
          "req-r14h-accept-1",
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });

      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.regulatoryRegistryService.hasActiveMatchingSuppression(
          driverA,
          Date.now(),
          {
            platformCode: "forwarder_sandbox",
            serviceBucket: "standard_taxi",
            failClosedOnUnknownScope: true,
          },
        ),
      ).toBe(true);
      expect(
        h.auditNotificationService
          .listAuditLogs()
          .filter(
            (entry) =>
              entry.resourceId === h.ingested.mirrorOrderId &&
              entry.requestId === "req-r14h-accept-1",
          ),
      ).toHaveLength(0);

      // Own claim was cleanly released; lifting suppression allows retry to succeed
      h.setSuppressionActive(false);
      const retry = await h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r14h-accept-retry",
      );
      expect(retry.data.outcome).toBe("accept_pending");
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(1);
    }

    // 2) relayDriverAccept: same-scope suppression turns active at start of final findOrderByMirrorId
    {
      const h = await setupHHarness({
        externalOrderId: "r14h-relay-final-mirror",
        suppressionBucket: "standard_taxi",
      });
      armSuppressionOnFinalMirrorRead(h.forwarderRepository, () => {
        h.setSuppressionActive(true);
      });

      await expect(
        h.writer.controller.relayDriverAccept(
          h.ingested.mirrorOrderId,
          { driverId: driverA },
          "req-r14h-relay-1",
        ),
      ).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });

      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.auditNotificationService
          .listAuditLogs()
          .filter(
            (entry) =>
              entry.resourceId === h.ingested.mirrorOrderId &&
              entry.requestId === "req-r14h-relay-1",
          ),
      ).toHaveLength(0);

      h.setSuppressionActive(false);
      const retry = await h.writer.controller.relayDriverAccept(
        h.ingested.mirrorOrderId,
        { driverId: driverA },
        "req-r14h-relay-retry",
      );
      expect(retry.data.status).toBe("accept_pending");
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(1);
    }

    // 3) Positive control: different serviceBucket (business_dispatch) suppression does NOT block standard_taxi
    {
      const h = await setupHHarness({
        externalOrderId: "r14h-other-bucket",
        suppressionBucket: "business_dispatch",
      });
      armSuppressionOnFinalMirrorRead(h.forwarderRepository, () => {
        h.setSuppressionActive(true);
      });

      const res = await h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r14h-other-bucket-acc",
      );
      expect(res.data.outcome).toBe("accept_pending");
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(1);
    }

    // 4) Earlier activation at installPostClaimGate also rejects 409 MATCHING_SUPPRESSED with 0 adapter calls
    {
      const h = await setupHHarness({
        externalOrderId: "r14h-post-claim-gate",
        suppressionBucket: "standard_taxi",
      });
      const { pausedPromise, releaseGate } = installPostClaimGate(
        h.forwarderRepository,
      );
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r14h-gate-1",
      );
      await pausedPromise;
      h.setSuppressionActive(true);
      releaseGate();

      await expect(acceptPromise).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
    }
  });

  it("re-verifies live platform presence and descriptor before dispatch so going offline after claim aborts acceptForwardedOrder and relayDriverAccept with 0 adapter calls and allows retry once back online (R14-P)", async () => {
    const driverA = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const runPresenceOfflineGateScenario = async (
      entrypoint: "accept" | "relay",
    ) => {
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();
      const { forwarderRepository } = createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
        undefined,
        vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );

      const bound = await presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r14p-bind-${entrypoint}`,
      );
      await presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r14p-on-${entrypoint}`,
      );

      const ingested = await forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `r14p-${entrypoint}-1`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r14p-ing-${entrypoint}`,
      );
      await forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r14p-bcast-${entrypoint}`,
      );

      const { pausedPromise, releaseGate } =
        installPostClaimGate(forwarderRepository);

      const actionPromise =
        entrypoint === "accept"
          ? controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              `req-r14p-act-${entrypoint}`,
            )
          : controller.relayDriverAccept(
              ingested.mirrorOrderId,
              { driverId: driverA },
              `req-r14p-act-${entrypoint}`,
            );

      await pausedPromise;

      const offlineRes = await presenceController.setOffline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r14p-off-${entrypoint}`,
      );
      expect(offlineRes.data.status).toBe("offline");

      const detailWhileOffline = await controller.getDriverTaskView(
        ingested.mirrorOrderId,
        readWriteIdentity,
        undefined,
        `req-r14p-detail-${entrypoint}`,
      );
      expect(
        detailWhileOffline.data.availableActions?.find(
          (item) => item.action === "accept",
        )?.enabled,
      ).toBe(false);

      releaseGate();

      await expect(actionPromise).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(acceptSpy).toHaveBeenCalledTimes(0);
      expect(
        auditNotificationService
          .listAuditLogs()
          .filter(
            (entry) =>
              entry.resourceId === ingested.mirrorOrderId &&
              entry.requestId === `req-r14p-act-${entrypoint}`,
          ),
      ).toHaveLength(0);

      // Bringing platform back online releases the blocked state and retry succeeds cleanly
      await presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r14p-reon-${entrypoint}`,
      );
      const retryRes =
        entrypoint === "accept"
          ? await controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              `req-r14p-retry-${entrypoint}`,
            )
          : await controller.relayDriverAccept(
              ingested.mirrorOrderId,
              { driverId: driverA },
              `req-r14p-retry-${entrypoint}`,
            );
      expect(
        "outcome" in retryRes.data
          ? retryRes.data.outcome
          : retryRes.data.status,
      ).toBe("accept_pending");
      expect(acceptSpy).toHaveBeenCalledTimes(1);
    };

    await runPresenceOfflineGateScenario("accept");
    await runPresenceOfflineGateScenario("relay");
  });

  it("binds offerEpoch from the authoritative order snapshot before presence wait across acceptForwardedOrder, rejectForwardedOrder, and relayDriverAccept (R14-B)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const makePresenceAndForwarderInstance = async (options: {
      forwarderRepository: ForwarderRepository;
      auditNotificationService: AuditNotificationService;
      regulatoryRegistryService: RegulatoryRegistryService;
      vehicleEligibilityService: VehicleEligibilityService;
      presenceRecords: Map<string, Map<string, Record<string, unknown>>>;
    }) => {
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
      const forwarderService = new ForwarderService(
        options.regulatoryRegistryService,
        options.auditNotificationService,
        [sandboxAdapter],
        options.forwarderRepository,
        undefined,
        options.vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      (
        presenceService as unknown as {
          memory: Map<string, Map<string, Record<string, unknown>>>;
        }
      ).memory = options.presenceRecords;
      const presenceController = new PlatformPresenceController(
        presenceService,
        options.auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        options.auditNotificationService,
        options.regulatoryRegistryService,
        presenceService,
      );
      return {
        forwarderService,
        presenceService,
        presenceController,
        controller,
        acceptSpy,
      };
    };

    // Case ①: reader runs onModuleInit after ingest (before broadcast).
    // Writer broadcasts round 1 and GET detail confirms buttons are enabled.
    // First accept/reject/relay on reader must succeed on the very first attempt (not 409 FORWARDED_OFFER_SUPERSEDED).
    for (const entrypoint of ["accept", "reject", "relay"] as const) {
      const { forwarderRepository } = createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const presenceRecords = new Map<
        string,
        Map<string, Record<string, unknown>>
      >();

      const writer = await makePresenceAndForwarderInstance({
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        vehicleEligibilityService,
        presenceRecords,
      });
      const bound = await writer.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r14b1-bind-${entrypoint}`,
      );
      await writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r14b1-on-${entrypoint}`,
      );

      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `r14b1-${entrypoint}-1`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r14b1-ing-${entrypoint}`,
      );

      // Reader boots after ingest while status is still "received" (offerEpoch=0)
      const reader = await makePresenceAndForwarderInstance({
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        vehicleEligibilityService,
        presenceRecords,
      });

      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r14b1-bcast-${entrypoint}`,
      );
      const writerDetail = await writer.controller.getDriverTaskView(
        ingested.mirrorOrderId,
        readWriteIdentity,
        undefined,
        `req-r14b1-view-${entrypoint}`,
      );
      expect(
        writerDetail.data.availableActions?.find((a) => a.action === "accept")
          ?.enabled,
      ).toBe(true);
      expect(
        writerDetail.data.availableActions?.find((a) => a.action === "reject")
          ?.enabled,
      ).toBe(true);

      if (entrypoint === "accept") {
        const res = await reader.controller.acceptForwardedOrder(
          ingested.mirrorOrderId,
          readWriteIdentity,
          {},
          `req-r14b1-first-${entrypoint}`,
        );
        expect(res.data.outcome).toBe("accept_pending");
        expect(reader.acceptSpy).toHaveBeenCalledTimes(1);
      } else if (entrypoint === "reject") {
        const res = await reader.controller.rejectForwardedOrder(
          ingested.mirrorOrderId,
          readWriteIdentity,
          { reason: "declined" },
          `req-r14b1-first-${entrypoint}`,
        );
        expect(res.data.outcome).toBe("rejected");
        expect(reader.acceptSpy).toHaveBeenCalledTimes(0);
      } else {
        const res = await reader.controller.relayDriverAccept(
          ingested.mirrorOrderId,
          { driverId: driverA },
          `req-r14b1-first-${entrypoint}`,
        );
        expect(res.data.status).toBe("accept_pending");
        expect(reader.acceptSpy).toHaveBeenCalledTimes(1);
      }
    }

    // Case ②: cold instance starts BEFORE ingest. First request pauses on its
    // first call to real presence.getDriverPlatformPresenceForForwarder.
    // Writer moves order to round 2 (re-dispatch to same driverA), and cold's
    // own GET detail reads round 2 before the paused request is released.
    // All 3 entrypoints must reject with 409 FORWARDED_OFFER_SUPERSEDED, 0 adapter calls,
    // no candidate removal, and no epoch-2 audit entry for the stale requestId.
    for (const entrypoint of ["accept", "reject", "relay"] as const) {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const presenceRecords = new Map<
        string,
        Map<string, Record<string, unknown>>
      >();

      const cold = await makePresenceAndForwarderInstance({
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        vehicleEligibilityService: undefined as never,
        presenceRecords,
      });
      const writer = await makePresenceAndForwarderInstance({
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        vehicleEligibilityService: undefined as never,
        presenceRecords,
      });

      const bound = await writer.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r14b2-bind-${entrypoint}`,
      );
      await writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r14b2-on-${entrypoint}`,
      );

      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: `r14b2-${entrypoint}-1`,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r14b2-ing-${entrypoint}`,
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r14b2-bcast1-${entrypoint}`,
      );

      let presencePausedResolve!: () => void;
      const presencePausedPromise = new Promise<void>((resolve) => {
        presencePausedResolve = resolve;
      });
      let releasePresenceGate!: () => void;
      const presenceGate = new Promise<void>((resolve) => {
        releasePresenceGate = resolve;
      });
      let presenceCallCount = 0;
      const origPresence =
        cold.presenceService.getDriverPlatformPresenceForForwarder.bind(
          cold.presenceService,
        );
      vi.spyOn(
        cold.presenceService,
        "getDriverPlatformPresenceForForwarder",
      ).mockImplementation(async (dId, pCode) => {
        presenceCallCount += 1;
        if (presenceCallCount === 1) {
          presencePausedResolve();
          await presenceGate;
        }
        return origPresence(dId, pCode);
      });

      const staleReqId = `req-r14b2-stale-${entrypoint}`;
      const stalePromise =
        entrypoint === "accept"
          ? cold.controller.acceptForwardedOrder(
              ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              staleReqId,
            )
          : entrypoint === "reject"
            ? cold.controller.rejectForwardedOrder(
                ingested.mirrorOrderId,
                readWriteIdentity,
                { reason: "declined" },
                staleReqId,
              )
            : cold.controller.relayDriverAccept(
                ingested.mirrorOrderId,
                { driverId: driverA },
                staleReqId,
              );

      await presencePausedPromise;

      // Writer advances order to round 2 and re-offers to the same driverA
      await writer.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        `req-r14b2-lost-${entrypoint}`,
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r14b2-bcast2-${entrypoint}`,
      );

      // Cold instance reads round 2 via GET detail before the paused request resumes
      const coldDetailR2 = await cold.controller.getDriverTaskView(
        ingested.mirrorOrderId,
        readWriteIdentity,
        undefined,
        `req-r14b2-getr2-${entrypoint}`,
      );
      expect(coldDetailR2.data.localStatus).toBe("broadcasted");

      releasePresenceGate();

      await expect(stalePromise).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(cold.acceptSpy).toHaveBeenCalledTimes(0);

      const storedAfter = storedOrders.get(ingested.mirrorOrderId) as {
        offerEpoch?: number;
        candidateDriverIds?: string[];
        driverActionAudits?: Array<{ requestId?: string; offerEpoch?: number }>;
      };
      expect(storedAfter.offerEpoch).toBe(2);
      expect(storedAfter.candidateDriverIds).toContain(driverA);
      expect(
        (storedAfter.driverActionAudits ?? []).some(
          (audit) => audit.requestId === staleReqId,
        ),
      ).toBe(false);
    }

    // Case ②-removed: driverA removed in round 2 -> 404 DRIVER_TASK_VIEW_NOT_FOUND with no side effects
    {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const presenceRecords = new Map<
        string,
        Map<string, Record<string, unknown>>
      >();

      const cold = await makePresenceAndForwarderInstance({
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        vehicleEligibilityService: undefined as never,
        presenceRecords,
      });
      const writer = await makePresenceAndForwarderInstance({
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        vehicleEligibilityService: undefined as never,
        presenceRecords,
      });

      const bound = await writer.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r14b2-rem-bind",
      );
      await writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r14b2-rem-on",
      );
      const driverBIdentity: BootstrapRequestIdentity = {
        ...driverIdentity(driverB),
        scopes: ["dispatch:read", "driver:read", "driver:write"],
      };
      const boundB = await writer.presenceController.bindAccount(
        driverBIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r14b2-rem-bind-b",
      );
      await writer.presenceController.setOnline(
        driverBIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: boundB.data.accountId,
          expectedBindingEpoch: boundB.data.bindingEpoch,
        },
        undefined,
        "req-r14b2-rem-on-b",
      );

      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r14b2-removed-1",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r14b2-rem-ing",
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r14b2-rem-bcast1",
      );

      let presencePausedResolve!: () => void;
      const presencePausedPromise = new Promise<void>((resolve) => {
        presencePausedResolve = resolve;
      });
      let releasePresenceGate!: () => void;
      const presenceGate = new Promise<void>((resolve) => {
        releasePresenceGate = resolve;
      });
      let presenceCallCount = 0;
      const origPresence =
        cold.presenceService.getDriverPlatformPresenceForForwarder.bind(
          cold.presenceService,
        );
      vi.spyOn(
        cold.presenceService,
        "getDriverPlatformPresenceForForwarder",
      ).mockImplementation(async (dId, pCode) => {
        presenceCallCount += 1;
        if (presenceCallCount === 1) {
          presencePausedResolve();
          await presenceGate;
        }
        return origPresence(dId, pCode);
      });

      const stalePromise = cold.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r14b2-rem-stale",
      );
      await presencePausedPromise;

      await writer.forwarderService.syncNativeStatus(
        ingested.mirrorOrderId,
        { nativeStatus: "lost_race" },
        "req-r14b2-rem-lost",
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverB] },
        "req-r14b2-rem-bcast2",
      );
      await expect(
        cold.controller.getDriverTaskView(
          ingested.mirrorOrderId,
          readWriteIdentity,
          undefined,
          "req-r14b2-rem-get",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });

      releasePresenceGate();
      await expect(stalePromise).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(cold.acceptSpy).toHaveBeenCalledTimes(0);
      expect(
        (
          (
            storedOrders.get(ingested.mirrorOrderId) as {
              driverActionAudits?: Array<{ requestId?: string }>;
            }
          )?.driverActionAudits ?? []
        ).some((audit) => audit.requestId === "req-r14b2-rem-stale"),
      ).toBe(false);
    }
  });

  it("allows legacy broadcasted rows without offerEpoch, driverActionAudits, or acceptRelayClaims to be accepted and retried idempotently (R14-L)", async () => {
    const driverA = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const { storedOrders, forwarderRepository } = createR12EClaimRaceHarness();
    const legacyId = "FWD-r14l-legacy-001";
    const createdAt = "2026-12-14T00:00:01.000Z";
    const updatedAt = "2026-12-14T00:00:02.000Z";
    // Legacy shape matching integration test lines 164-190: broadcasted without offerEpoch, driverActionAudits, or acceptRelayClaim(s)
    storedOrders.set(legacyId, {
      mirrorOrderId: legacyId,
      platformCode: "forwarder_sandbox",
      externalOrderId: "ext-r14l-legacy-001",
      status: "broadcasted",
      candidateDriverIds: [driverA],
      acceptedDriverId: null,
      payload: {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
        serviceBucket: "standard_taxi",
      },
      authoritativeSnapshot: {
        serviceBucket: "standard_taxi",
      },
      lastNativeStatus: null,
      lastSyncError: null,
      manualFallback: {
        required: false,
        reason: null,
        engagedAt: null,
      },
      reconciliationJob: null,
      createdAt,
      updatedAt,
    });

    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
      forwarderRepository,
    );
    await forwarderService.onModuleInit();
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
    );

    const detail = await controller.getDriverTaskView(
      legacyId,
      readWriteIdentity,
      undefined,
      "req-r14l-detail",
    );
    expect(
      detail.data.availableActions?.find((a) => a.action === "accept")?.enabled,
    ).toBe(true);

    const firstAccept = await controller.acceptForwardedOrder(
      legacyId,
      readWriteIdentity,
      {},
      "req-r14l-accept-1",
    );
    expect(firstAccept.data.outcome).toBe("accept_pending");
    expect(acceptSpy).toHaveBeenCalledTimes(1);

    const retryAccept = await controller.acceptForwardedOrder(
      legacyId,
      readWriteIdentity,
      {},
      "req-r14l-accept-1",
    );
    expect(retryAccept.data.outcome).toBe("accept_pending");
    expect(retryAccept.data.actionReceipt?.auditId).toBe(
      firstAccept.data.actionReceipt?.auditId,
    );
    expect(acceptSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates per-driver in-flight accept claims across 3 instances and preserves claims across concurrent same-round persistChanges (R14-E)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const idB: BootstrapRequestIdentity = {
      ...driverIdentity(driverB),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const makeThreeInstanceHarness = async () => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const createInstance = async () => {
        const sandboxAdapter = new SandboxAdapter();
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
        );
        await forwarderService.onModuleInit();
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
        );
        return { forwarderService, controller, sandboxAdapter };
      };
      return {
        storedOrders,
        forwarderRepository,
        createInstance,
      };
    };

    // Case ①: inst1(A) and inst2(B) both execute adapter.accept and pause return; inst3 retries A with same requestId.
    // A must only be sent once (not A/B/A) and inst1 & inst3 must share the same actionReceipt.auditId.
    {
      const h = await makeThreeInstanceHarness();
      const inst1 = await h.createInstance();
      const inst2 = await h.createInstance();
      const inst3 = await h.createInstance();

      const ingested = await inst1.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r14e-case1-001",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r14e1-ing",
      );
      await inst1.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r14e1-bcast",
      );

      let aSentResolve!: () => void;
      const aSentPromise = new Promise<void>((r) => {
        aSentResolve = r;
      });
      let aReturnRelease!: () => void;
      const aReturnGate = new Promise<void>((r) => {
        aReturnRelease = r;
      });
      let bSentResolve!: () => void;
      const bSentPromise = new Promise<void>((r) => {
        bSentResolve = r;
      });
      let bReturnRelease!: () => void;
      const bReturnGate = new Promise<void>((r) => {
        bReturnRelease = r;
      });

      const sentByDriver: string[] = [];
      const wrapAdapter = (
        adapter: SandboxAdapter,
        onSend?: () => Promise<void>,
      ) => {
        const orig = adapter.accept.bind(adapter);
        vi.spyOn(adapter, "accept").mockImplementation(async (input) => {
          sentByDriver.push(input.driverId);
          const res = await orig(input);
          if (onSend) {
            await onSend();
          }
          return res;
        });
      };

      wrapAdapter(inst1.sandboxAdapter, async () => {
        aSentResolve();
        await aReturnGate;
      });
      wrapAdapter(inst2.sandboxAdapter, async () => {
        bSentResolve();
        await bReturnGate;
      });
      wrapAdapter(inst3.sandboxAdapter);

      const p1 = inst1.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        idA,
        {},
        "req-r14e1-A",
      );
      await aSentPromise;

      const p2 = inst2.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        idB,
        {},
        "req-r14e1-B",
      );
      await bSentPromise;

      const p3 = inst3.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        idA,
        {},
        "req-r14e1-A",
      );

      // Allow inst3 to run claimAcceptRelay and enter awaitAcceptRelayResolution;
      // verify inst3 is blocked on A's claim (neither completed nor double-dispatched)
      let p3SettledEarly = false;
      void p3.then(
        () => {
          p3SettledEarly = true;
        },
        () => {
          p3SettledEarly = true;
        },
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(p3SettledEarly).toBe(false);
      expect(sentByDriver.filter((d) => d === driverA)).toHaveLength(1);

      aReturnRelease();
      const [r1, r3] = await Promise.all([p1, p3]);
      bReturnRelease();
      await expect(p2).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });

      expect(sentByDriver.filter((d) => d === driverA)).toHaveLength(1);
      expect(sentByDriver.filter((d) => d === driverB)).toHaveLength(1);
      expect(r1.data.outcome).toBe("accept_pending");
      expect(r3.data.outcome).toBe("accept_pending");
      expect(r3.data.actionReceipt?.auditId).toBe(
        r1.data.actionReceipt?.auditId,
      );
    }

    // Case ②: inst2(B) rejects and pauses right before repo.persistChanges;
    // inst1(A) acquires claim, sends adapter.accept, and pauses return;
    // release inst2's persistChanges (same round, newer updatedAt, B removed);
    // inst3 retries A with same requestId -> A must still only be sent once and share receipt.
    {
      const h = await makeThreeInstanceHarness();
      const inst1 = await h.createInstance();
      const inst2 = await h.createInstance();
      const inst3 = await h.createInstance();

      const ingested = await inst1.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r14e-case2-001",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r14e2-ing",
      );
      await inst1.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r14e2-bcast",
      );

      let rejectPersistPausedResolve!: () => void;
      const rejectPersistPausedPromise = new Promise<void>((r) => {
        rejectPersistPausedResolve = r;
      });
      let releaseRejectPersist!: () => void;
      const rejectPersistGate = new Promise<void>((r) => {
        releaseRejectPersist = r;
      });
      const origPersist = h.forwarderRepository.persistChanges.bind(
        h.forwarderRepository,
      );
      let pausedBRejectPersist = false;
      vi.spyOn(h.forwarderRepository, "persistChanges").mockImplementation(
        async (changes) => {
          const firstOrder = changes.forwardedOrders?.[0];
          if (
            !pausedBRejectPersist &&
            firstOrder?.mirrorOrderId === ingested.mirrorOrderId &&
            firstOrder.status === "broadcasted" &&
            !firstOrder.candidateDriverIds.includes(driverB)
          ) {
            pausedBRejectPersist = true;
            rejectPersistPausedResolve();
            await rejectPersistGate;
          }
          return origPersist(changes);
        },
      );

      let aSentResolve!: () => void;
      const aSentPromise = new Promise<void>((r) => {
        aSentResolve = r;
      });
      let aReturnRelease!: () => void;
      const aReturnGate = new Promise<void>((r) => {
        aReturnRelease = r;
      });
      const sentByDriver: string[] = [];
      const wrapAdapter = (
        adapter: SandboxAdapter,
        onSend?: () => Promise<void>,
      ) => {
        const orig = adapter.accept.bind(adapter);
        vi.spyOn(adapter, "accept").mockImplementation(async (input) => {
          sentByDriver.push(input.driverId);
          const res = await orig(input);
          if (onSend) {
            await onSend();
          }
          return res;
        });
      };
      wrapAdapter(inst1.sandboxAdapter, async () => {
        aSentResolve();
        await aReturnGate;
      });
      wrapAdapter(inst3.sandboxAdapter);

      const pRejectB = inst2.controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        idB,
        { reason: "declined" },
        "req-r14e2-B-reject",
      );
      await rejectPersistPausedPromise;

      const pAcceptA1 = inst1.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        idA,
        {},
        "req-r14e2-A",
      );
      await aSentPromise;

      releaseRejectPersist();
      const rejectRes = await pRejectB;
      expect(rejectRes.data.outcome).toBe("rejected");

      const pAcceptA3 = inst3.controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        idA,
        {},
        "req-r14e2-A",
      );
      await new Promise((r) => setTimeout(r, 80));

      aReturnRelease();
      const [resA1, resA3] = await Promise.all([pAcceptA1, pAcceptA3]);

      expect(sentByDriver.filter((d) => d === driverA)).toHaveLength(1);
      expect(resA1.data.outcome).toBe("accept_pending");
      expect(resA3.data.outcome).toBe("accept_pending");
      expect(resA3.data.actionReceipt?.auditId).toBe(
        resA1.data.actionReceipt?.auditId,
      );
      const storedAfter = h.storedOrders.get(ingested.mirrorOrderId) as {
        driverActionAudits?: Array<{ driverId?: string; action?: string }>;
      };
      expect(
        (storedAfter.driverActionAudits ?? []).some(
          (a) => a.driverId === driverB && a.action === "reject",
        ),
      ).toBe(true);
    }
  });

  it("blocks acceptForwardedOrder and relayDriverAccept with 0 adapter calls when same-scope suppression or offline transition happens while paused at post-claim findOrderByMirrorId after setImmediate (R15-A)", async () => {
    const driverA = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const setupR15AHarness = async (options: {
      externalOrderId: string;
      suppressionBucket: "standard_taxi" | "business_dispatch";
    }) => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      let suppressionActive = false;
      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: vi.fn(async () => {
          if (!suppressionActive) return [];
          const nowIso = new Date().toISOString();
          const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
          return [
            {
              source_incident_id: `inc-r15a-${options.externalOrderId}`,
              driver_id: driverA,
              active: true,
              reason_code: "INCIDENT_SUPPRESSION",
              expires_at: expiresAt,
              lifted_at: null,
              updated_at: nowIso,
              record: {
                suppressionId: `incident:inc-r15a-${options.externalOrderId}`,
                sourceIncidentId: `inc-r15a-${options.externalOrderId}`,
                driverId: driverA,
                reasonCode: "INCIDENT_SUPPRESSION",
                active: true,
                platformCode: "forwarder_sandbox",
                serviceBucket: options.suppressionBucket,
                expiresAt,
                liftedAt: null,
                updatedAt: nowIso,
              },
            },
          ];
        }),
      };

      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        registryRepoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );

      const createInstance = async () => {
        const sandboxAdapter = new SandboxAdapter();
        const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
          undefined,
          vehicleEligibilityService,
        );
        await forwarderService.onModuleInit();
        const presenceService = new PlatformPresenceService(
          undefined,
          forwarderService,
          undefined,
          sandboxAdapter,
        );
        const presenceController = new PlatformPresenceController(
          presenceService,
          auditNotificationService,
        );
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
          presenceService,
        );
        return {
          forwarderService,
          presenceService,
          presenceController,
          controller,
          acceptSpy,
        };
      };

      const writer = await createInstance();
      const bound = await writer.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r15a-bind-${options.externalOrderId}`,
      );
      await writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r15a-on-${options.externalOrderId}`,
      );
      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: options.externalOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r15a-ing-${options.externalOrderId}`,
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r15a-bcast-${options.externalOrderId}`,
      );

      return {
        storedOrders,
        forwarderRepository,
        auditNotificationService,
        regulatoryRegistryService,
        bound,
        writer,
        ingested,
        setSuppressionActive: (active: boolean) => {
          suppressionActive = active;
        },
      };
    };

    const pausePostClaimMirrorRead = (
      forwarderRepository: ForwarderRepository,
    ) => {
      let claimAcquired = false;
      let paused = false;
      let pausedResolve!: () => void;
      const pausedPromise = new Promise<void>((r) => {
        pausedResolve = r;
      });
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const origClaim =
        forwarderRepository.claimAcceptRelay.bind(forwarderRepository);
      vi.spyOn(forwarderRepository, "claimAcceptRelay").mockImplementation(
        async (input) => {
          const outcome = await origClaim(input);
          if (outcome === "acquired") {
            claimAcquired = true;
          }
          return outcome;
        },
      );
      const origFindByMirror =
        forwarderRepository.findOrderByMirrorId.bind(forwarderRepository);
      vi.spyOn(forwarderRepository, "findOrderByMirrorId").mockImplementation(
        async (mirrorOrderId) => {
          if (claimAcquired && !paused) {
            paused = true;
            pausedResolve();
            await gate;
          }
          return origFindByMirror(mirrorOrderId);
        },
      );
      return { pausedPromise, releaseGate };
    };

    // Case 1: Same-scope suppression activates while paused at post-claim findOrderByMirrorId (after setImmediate)
    for (const entrypoint of ["accept", "relay"] as const) {
      const h = await setupR15AHarness({
        externalOrderId: `r15a-supp-${entrypoint}`,
        suppressionBucket: "standard_taxi",
      });
      const { pausedPromise, releaseGate } = pausePostClaimMirrorRead(
        h.forwarderRepository,
      );
      const actionPromise =
        entrypoint === "accept"
          ? h.writer.controller.acceptForwardedOrder(
              h.ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              `req-r15a-supp-${entrypoint}`,
            )
          : h.writer.controller.relayDriverAccept(
              h.ingested.mirrorOrderId,
              { driverId: driverA },
              `req-r15a-supp-${entrypoint}`,
            );

      await pausedPromise;
      await new Promise((r) => setImmediate(r));
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);

      h.setSuppressionActive(true);
      releaseGate();

      await expect(actionPromise).rejects.toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.regulatoryRegistryService.hasActiveMatchingSuppression(
          driverA,
          Date.now(),
          {
            platformCode: "forwarder_sandbox",
            serviceBucket: "standard_taxi",
            failClosedOnUnknownScope: true,
          },
        ),
      ).toBe(true);
      expect(
        h.auditNotificationService
          .listAuditLogs()
          .filter(
            (entry) =>
              entry.resourceId === h.ingested.mirrorOrderId &&
              entry.requestId === `req-r15a-supp-${entrypoint}`,
          ),
      ).toHaveLength(0);

      // Own claim was released; lifting suppression lets retry succeed
      h.setSuppressionActive(false);
      const retry =
        entrypoint === "accept"
          ? await h.writer.controller.acceptForwardedOrder(
              h.ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              `req-r15a-supp-retry-${entrypoint}`,
            )
          : await h.writer.controller.relayDriverAccept(
              h.ingested.mirrorOrderId,
              { driverId: driverA },
              `req-r15a-supp-retry-${entrypoint}`,
            );
      expect(
        "outcome" in retry.data ? retry.data.outcome : retry.data.status,
      ).toBe("accept_pending");
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(1);
    }

    // Case 2: Platform setOffline completes while paused at post-claim findOrderByMirrorId (after setImmediate)
    for (const entrypoint of ["accept", "relay"] as const) {
      const h = await setupR15AHarness({
        externalOrderId: `r15a-off-${entrypoint}`,
        suppressionBucket: "standard_taxi",
      });
      const { pausedPromise, releaseGate } = pausePostClaimMirrorRead(
        h.forwarderRepository,
      );
      const actionPromise =
        entrypoint === "accept"
          ? h.writer.controller.acceptForwardedOrder(
              h.ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              `req-r15a-off-${entrypoint}`,
            )
          : h.writer.controller.relayDriverAccept(
              h.ingested.mirrorOrderId,
              { driverId: driverA },
              `req-r15a-off-${entrypoint}`,
            );

      await pausedPromise;
      await new Promise((r) => setImmediate(r));
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);

      const offlineRes = await h.writer.presenceController.setOffline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          expectedAccountId: h.bound.data.accountId,
          expectedBindingEpoch: h.bound.data.bindingEpoch,
        },
        undefined,
        `req-r15a-setoff-${entrypoint}`,
      );
      expect(offlineRes.data.status).toBe("offline");
      const detail = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        undefined,
        `req-r15a-detail-${entrypoint}`,
      );
      expect(
        detail.data.availableActions?.find((a) => a.action === "accept")
          ?.enabled,
      ).toBe(false);

      releaseGate();

      await expect(actionPromise).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
      expect(
        h.auditNotificationService
          .listAuditLogs()
          .filter(
            (entry) =>
              entry.resourceId === h.ingested.mirrorOrderId &&
              entry.requestId === `req-r15a-off-${entrypoint}`,
          ),
      ).toHaveLength(0);

      // Going back online allows retry to succeed (claim was released)
      await h.writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: h.bound.data.accountId,
          expectedBindingEpoch: h.bound.data.bindingEpoch,
        },
        undefined,
        `req-r15a-reon-${entrypoint}`,
      );
      const retry =
        entrypoint === "accept"
          ? await h.writer.controller.acceptForwardedOrder(
              h.ingested.mirrorOrderId,
              readWriteIdentity,
              {},
              `req-r15a-off-retry-${entrypoint}`,
            )
          : await h.writer.controller.relayDriverAccept(
              h.ingested.mirrorOrderId,
              { driverId: driverA },
              `req-r15a-off-retry-${entrypoint}`,
            );
      expect(
        "outcome" in retry.data ? retry.data.outcome : retry.data.status,
      ).toBe("accept_pending");
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(1);
    }

    // Positive control: no incident and different-bucket suppression still succeed
    {
      const h = await setupR15AHarness({
        externalOrderId: "r15a-other-bucket",
        suppressionBucket: "business_dispatch",
      });
      const { pausedPromise, releaseGate } = pausePostClaimMirrorRead(
        h.forwarderRepository,
      );
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r15a-pos",
      );
      await pausedPromise;
      await new Promise((r) => setImmediate(r));
      h.setSuppressionActive(true);
      releaseGate();
      const res = await acceptPromise;
      expect(res.data.outcome).toBe("accept_pending");
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(1);
    }
  });

  it("blocks dispatch in reverse race when paused on post-claim loadDriverMatchingSuppressions after setImmediate across re-broadcast, reject, cancel, and stale claim takeover (R15-B)", async () => {
    const driverA = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const setupR15BHarness = async (externalOrderId: string) => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      let suppressionLoadsAfterClaim = 0;
      let claimAcquired = false;
      let pausedResolve!: () => void;
      const pausedPromise = new Promise<void>((r) => {
        pausedResolve = r;
      });
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const registryRepoStub = {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: vi.fn(async () => {
          if (claimAcquired) {
            suppressionLoadsAfterClaim += 1;
            if (suppressionLoadsAfterClaim === 1) {
              pausedResolve();
              await gate;
            }
          }
          return [];
        }),
      };
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        registryRepoStub as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sharedPresenceMemory = new Map<
        string,
        Map<string, Record<string, unknown>>
      >();

      const createInstance = async () => {
        const sandboxAdapter = new SandboxAdapter();
        const acceptSpy = vi.spyOn(sandboxAdapter, "accept");
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
          undefined,
          vehicleEligibilityService,
        );
        await forwarderService.onModuleInit();
        const presenceService = new PlatformPresenceService(
          undefined,
          forwarderService,
          undefined,
          sandboxAdapter,
        );
        (
          presenceService as unknown as {
            memory: Map<string, Map<string, Record<string, unknown>>>;
          }
        ).memory = sharedPresenceMemory;
        const presenceController = new PlatformPresenceController(
          presenceService,
          auditNotificationService,
        );
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
          presenceService,
        );
        return {
          forwarderService,
          presenceService,
          presenceController,
          controller,
          acceptSpy,
        };
      };

      const writer = await createInstance();
      const bound = await writer.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r15b-bind-${externalOrderId}`,
      );
      await writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r15b-on-${externalOrderId}`,
      );
      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r15b-ing-${externalOrderId}`,
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, "drv-demo-004"] },
        `req-r15b-bcast-${externalOrderId}`,
      );

      const origClaim =
        forwarderRepository.claimAcceptRelay.bind(forwarderRepository);
      let armedOnce = false;
      vi.spyOn(forwarderRepository, "claimAcceptRelay").mockImplementation(
        async (input) => {
          const outcome = await origClaim(input);
          if (outcome === "acquired" && !armedOnce) {
            armedOnce = true;
            claimAcquired = true;
          }
          return outcome;
        },
      );

      return {
        storedOrders,
        forwarderRepository,
        writer,
        createInstance,
        ingested,
        pausedPromise,
        releaseGate,
      };
    };

    // Case 1: Same-driver re-broadcast while paused on 2nd loadDriverMatchingSuppressions -> 409, 0 adapter calls
    {
      const h = await setupR15BHarness("r15b-rebroadcast");
      const peer = await h.createInstance();
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r15b-1",
      );
      await h.pausedPromise;
      await new Promise((r) => setImmediate(r));
      await peer.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, "drv-demo-004"] },
        "req-r15b-1-peer",
      );
      h.releaseGate();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 409,
        code: "FORWARDED_OFFER_SUPERSEDED",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
    }

    // Case 2: Same-driver reject while paused on 2nd loadDriverMatchingSuppressions -> 404, 0 adapter calls
    {
      const h = await setupR15BHarness("r15b-reject");
      const peer = await h.createInstance();
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r15b-2",
      );
      await h.pausedPromise;
      await new Promise((r) => setImmediate(r));
      await peer.controller.rejectForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        { reason: "declined" },
        "req-r15b-2-peer",
      );
      h.releaseGate();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
    }

    // Case 3: syncNativeStatus(cancelled_by_platform) while paused on 2nd loadDriverMatchingSuppressions -> 404, 0 adapter calls
    {
      const h = await setupR15BHarness("r15b-cancel");
      const peer = await h.createInstance();
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r15b-3",
      );
      await h.pausedPromise;
      await new Promise((r) => setImmediate(r));
      await peer.forwarderService.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "cancelled_by_platform" },
        "req-r15b-3-peer",
      );
      h.releaseGate();
      await expect(acceptPromise).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
    }

    // Case 4: Advance Date to claimedAt + 20001ms and acquire new claim via repo.claimAcceptRelay -> 0 adapter calls & new holder preserved
    {
      const h = await setupR15BHarness("r15b-takeover");
      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        "req-r15b-4",
      );
      await h.pausedPromise;
      await new Promise((r) => setImmediate(r));

      const stored = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        acceptRelayClaims?: Record<string, { claimedAt?: string }>;
      };
      const claimedAtMs = Date.parse(
        stored.acceptRelayClaims?.[driverA]?.claimedAt ?? "",
      );
      const dateSpy = vi
        .spyOn(Date, "now")
        .mockReturnValue(claimedAtMs + 20_001);
      try {
        const peerClaimOutcome = await h.forwarderRepository.claimAcceptRelay({
          mirrorOrderId: h.ingested.mirrorOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-r15b-4-new",
          instanceId: "inst-peer-r15b-4",
          claimId: "claim-r15b-4-new",
        });
        expect(peerClaimOutcome).toBe("acquired");
        const afterPeerClaim = h.storedOrders.get(h.ingested.mirrorOrderId) as {
          acceptRelayClaims?: Record<string, { claimedAt?: string }>;
        };
        expect(afterPeerClaim.acceptRelayClaims?.[driverA]?.claimedAt).toBe(
          new Date(claimedAtMs + 20_001).toISOString(),
        );
        h.releaseGate();

        await expect(acceptPromise).rejects.toMatchObject({
          status: 502,
          code: "FORWARDER_ACCEPT_RELAY_FAILED",
        });
        expect(h.writer.acceptSpy).toHaveBeenCalledTimes(0);
        const postReleaseClaim = await h.forwarderRepository.claimAcceptRelay({
          mirrorOrderId: h.ingested.mirrorOrderId,
          offerEpoch: 1,
          driverId: driverA,
          requestId: "req-r15b-4-probe",
          instanceId: "inst-probe",
          claimId: "claim-r15b-4-probe",
        });
        expect(postReleaseClaim).toBe("held_by_other");
      } finally {
        dateSpy.mockRestore();
      }
    }
  });

  it("blocks duplicate adapter.accept on same-round retry after claimedAt + 20001ms when writer already dispatched adapter.accept and only its return is pending (R15-C)", async () => {
    const driverA = "drv-demo-001";
    const readWriteIdentity: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const setupR15CHarness = async (externalOrderId: string) => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const vehicleEligibilityService = new VehicleEligibilityService(
        regulatoryRegistryService,
        auditNotificationService,
      );
      const sharedPresenceMemory = new Map<
        string,
        Map<string, Record<string, unknown>>
      >();

      const createInstance = async () => {
        const sandboxAdapter = new SandboxAdapter();
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
          undefined,
          vehicleEligibilityService,
        );
        await forwarderService.onModuleInit();
        const presenceService = new PlatformPresenceService(
          undefined,
          forwarderService,
          undefined,
          sandboxAdapter,
        );
        (
          presenceService as unknown as {
            memory: Map<string, Map<string, Record<string, unknown>>>;
          }
        ).memory = sharedPresenceMemory;
        const presenceController = new PlatformPresenceController(
          presenceService,
          auditNotificationService,
        );
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
          presenceService,
        );
        return {
          sandboxAdapter,
          forwarderService,
          presenceController,
          controller,
        };
      };

      const writer = await createInstance();
      const peer = await createInstance();
      const bound = await writer.presenceController.bindAccount(
        readWriteIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r15c-bind-${externalOrderId}`,
      );
      await writer.presenceController.setOnline(
        readWriteIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r15c-on-${externalOrderId}`,
      );
      const ingested = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        `req-r15c-ing-${externalOrderId}`,
      );
      await writer.forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r15c-bcast-${externalOrderId}`,
      );
      return { storedOrders, writer, peer, ingested };
    };

    for (const offsetMs of [20_001, 19_999] as const) {
      const h = await setupR15CHarness(`r15c-${offsetMs}`);
      let adapterExecutedResolve!: () => void;
      const adapterExecutedPromise = new Promise<void>((r) => {
        adapterExecutedResolve = r;
      });
      let releaseReturn!: () => void;
      const returnGate = new Promise<void>((r) => {
        releaseReturn = r;
      });
      const acceptCalls: string[] = [];
      const origWriterAccept = h.writer.sandboxAdapter.accept.bind(
        h.writer.sandboxAdapter,
      );
      vi.spyOn(h.writer.sandboxAdapter, "accept").mockImplementation(
        async (input) => {
          acceptCalls.push(`writer:${input.driverId}`);
          const res = await origWriterAccept(input);
          adapterExecutedResolve();
          await returnGate;
          return res;
        },
      );
      const origPeerAccept = h.peer.sandboxAdapter.accept.bind(
        h.peer.sandboxAdapter,
      );
      vi.spyOn(h.peer.sandboxAdapter, "accept").mockImplementation(
        async (input) => {
          acceptCalls.push(`peer:${input.driverId}`);
          return origPeerAccept(input);
        },
      );

      const writerPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        readWriteIdentity,
        {},
        `req-r15c-same-${offsetMs}`,
      );
      await adapterExecutedPromise;

      const stored = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        acceptRelayClaims?: Record<string, { claimedAt?: string }>;
      };
      const claimedAtMs = Date.parse(
        stored.acceptRelayClaims?.[driverA]?.claimedAt ?? "",
      );
      const dateSpy = vi
        .spyOn(Date, "now")
        .mockReturnValue(claimedAtMs + offsetMs);
      try {
        const peerPromise = h.peer.controller.acceptForwardedOrder(
          h.ingested.mirrorOrderId,
          readWriteIdentity,
          {},
          `req-r15c-same-${offsetMs}`,
        );
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setTimeout(r, 80));

        releaseReturn();
        const [writerRes, peerRes] = await Promise.all([
          writerPromise,
          peerPromise,
        ]);
        expect(writerRes.data.outcome).toBe("accept_pending");
        expect(peerRes.data.outcome).toBe("accept_pending");
        expect(peerRes.data.actionReceipt?.auditId).toBe(
          writerRes.data.actionReceipt?.auditId,
        );
        expect(acceptCalls).toHaveLength(1);
      } finally {
        dateSpy.mockRestore();
      }
    }
  });

  it("executes atomic driver -> presence -> order FOR UPDATE transaction and commits markAcceptRelayDispatched before releasing locks and calling adapter.accept (R15-ABC-TX)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();
    const storedOrders = new Map<string, Record<string, unknown>>();
    const txLog: string[] = [];
    let releasedCount = 0;

    const executeQuery = async (sql: string, params?: unknown[]) => {
      if (
        sql.includes("reg.phase1_registry_drivers") &&
        sql.includes("FOR UPDATE")
      ) {
        txLog.push("lock:driver");
        return { rows: [{ driver_id: driverA }], rowCount: 1 };
      }
      if (sql.includes("ops.phase1_driver_matching_suppressions")) {
        txLog.push("read:suppressions");
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
        const mirrorOrderId = String(params?.[0]);
        const incoming = JSON.parse(String(params?.[6])) as Record<
          string,
          unknown
        >;
        storedOrders.set(mirrorOrderId, incoming);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
        return { rows: [], rowCount: 1 };
      }
      if (
        sql.includes("ops.phase1_forwarded_orders") &&
        sql.includes("FOR UPDATE")
      ) {
        txLog.push("lock:order");
      } else if (sql.includes("'state', 'dispatched'")) {
        txLog.push("cas:dispatched");
      }
      const handled = handleForwardedOrderClaimAndReadbackQuery(sql, params, {
        get: (id) => storedOrders.get(id),
        set: (id, rec) => storedOrders.set(id, rec),
        values: () => storedOrders.values(),
      });
      return handled ?? { rows: [], rowCount: 0 };
    };

    const dbStub = {
      isEnabled: () => true,
      query: vi.fn(executeQuery),
      connect: vi.fn(async () => ({
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            txLog.push(`tx:${sql}`);
            return { rows: [], rowCount: 0 };
          }
          return executeQuery(sql, params);
        }),
        release: vi.fn(() => {
          releasedCount += 1;
          txLog.push("tx:release");
        }),
      })),
    };

    const forwarderRepository = new ForwarderRepository(dbStub as never);
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async (
          _driverId?: string,
          executor?: {
            query: (sql: string, params?: unknown[]) => Promise<unknown>;
          },
        ) => {
          if (executor) {
            await executor.query(
              "SELECT source_incident_id FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
              [driverA],
            );
          }
          return [];
        },
        lockDriverMatchingAuthority: async (
          driverId: string,
          executor: {
            query: (sql: string, params?: unknown[]) => Promise<unknown>;
          },
        ) => {
          await executor.query(
            "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
            [driverId],
          );
          await executor.query(
            "SELECT source_incident_id FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
            [driverId],
          );
          return [];
        },
      } as never,
    );
    const sandboxAdapter = new SandboxAdapter();
    const acceptSpy = vi
      .spyOn(sandboxAdapter, "accept")
      .mockImplementation(async (input) => {
        // TX must already be committed & released BEFORE adapter.accept runs
        expect(txLog).toContain("tx:COMMIT");
        expect(txLog).toContain("tx:release");
        txLog.push("adapter:accept");
        return SandboxAdapter.prototype.accept.call(sandboxAdapter, input);
      });
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
      forwarderRepository,
    );
    await forwarderService.onModuleInit();
    const presenceService = new PlatformPresenceService(
      undefined,
      forwarderService,
      undefined,
      sandboxAdapter,
    );
    const presenceController = new PlatformPresenceController(
      presenceService,
      auditNotificationService,
    );
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
      presenceService,
    );

    const bound = await presenceController.bindAccount(
      idA,
      { platformCode: "forwarder_sandbox" },
      undefined,
      "req-r15tx-bind",
    );
    await presenceController.setOnline(
      idA,
      {
        platformCode: "forwarder_sandbox",
        tokenExpiresAt: validExpiry,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: bound.data.bindingEpoch,
      },
      undefined,
      "req-r15tx-on",
    );
    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r15-abc-tx",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r15tx-ing",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r15tx-b1",
    );

    txLog.length = 0;
    releasedCount = 0;

    const res = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      idA,
      {},
      "req-r15tx-acc",
    );
    expect(res.data.outcome).toBe("accept_pending");
    expect(acceptSpy).toHaveBeenCalledTimes(1);
    expect(releasedCount).toBe(1);
    expect(txLog.indexOf("tx:BEGIN")).toBeLessThan(
      txLog.indexOf("lock:driver"),
    );
    expect(txLog.indexOf("lock:driver")).toBeLessThan(
      txLog.indexOf("lock:order"),
    );
    expect(txLog.indexOf("lock:order")).toBeLessThan(
      txLog.indexOf("cas:dispatched"),
    );
    expect(txLog.indexOf("cas:dispatched")).toBeLessThan(
      txLog.indexOf("tx:COMMIT"),
    );
    expect(txLog.indexOf("tx:COMMIT")).toBeLessThan(
      txLog.indexOf("adapter:accept"),
    );
  });

  it("re-verifies driver platform presence after final findOrderByIdentity during broadcastOrder and aborts with NO_ELIGIBLE_FORWARDER_CANDIDATES without writing epoch 2 (R15-D)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const idB: BootstrapRequestIdentity = {
      ...driverIdentity(driverB),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const setupR15DHarness = async (externalOrderId: string) => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async () => [],
        } as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );

      const bindOnline = async (id: BootstrapRequestIdentity) => {
        const bound = await presenceController.bindAccount(
          id,
          { platformCode: "forwarder_sandbox" },
          undefined,
          `req-r15d-bind-${id.actorId}-${externalOrderId}`,
        );
        await presenceController.setOnline(
          id,
          {
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: validExpiry,
            expectedAccountId: bound.data.accountId,
            expectedBindingEpoch: bound.data.bindingEpoch,
          },
          undefined,
          `req-r15d-on-${id.actorId}-${externalOrderId}`,
        );
        return bound;
      };
      const boundA = await bindOnline(idA);
      await bindOnline(idB);

      const ingested = await forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        `req-r15d-ing-${externalOrderId}`,
      );
      await forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r15d-bcast1-${externalOrderId}`,
      );

      return {
        storedOrders,
        forwarderRepository,
        forwarderService,
        presenceController,
        boundA,
        ingested,
      };
    };

    // Case 1: Pause 2nd findOrderByIdentity on re-broadcast -> setOffline -> NO_ELIGIBLE_FORWARDER_CANDIDATES & offerEpoch remains 1
    {
      const h = await setupR15DHarness("r15d-offline");
      let findIdentityCalls = 0;
      let pausedResolve!: () => void;
      const pausedPromise = new Promise<void>((r) => {
        pausedResolve = r;
      });
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const origFindByIdentity = h.forwarderRepository.findOrderByIdentity.bind(
        h.forwarderRepository,
      );
      vi.spyOn(h.forwarderRepository, "findOrderByIdentity").mockImplementation(
        async (platformCode, externalOrderId) => {
          findIdentityCalls += 1;
          if (findIdentityCalls === 2) {
            pausedResolve();
            await gate;
          }
          return origFindByIdentity(platformCode, externalOrderId);
        },
      );

      const rebroadcastPromise = h.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r15d-bcast2-offline",
      );
      await pausedPromise;
      await h.presenceController.setOffline(
        idA,
        {
          platformCode: "forwarder_sandbox",
          expectedAccountId: h.boundA.data.accountId,
          expectedBindingEpoch: h.boundA.data.bindingEpoch,
        },
        undefined,
        "req-r15d-setoff",
      );
      releaseGate();

      await expect(rebroadcastPromise).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      expect(
        (
          h.storedOrders.get(h.ingested.mirrorOrderId) as {
            offerEpoch?: number;
          }
        ).offerEpoch,
      ).toBe(1);
    }

    // Case 2: Mixed candidates [driverA, driverB] -> driverA goes offline at 2nd findOrderByIdentity -> only [driverB] written on epoch 2
    {
      const h = await setupR15DHarness("r15d-mixed");
      let findIdentityCalls = 0;
      let pausedResolve!: () => void;
      const pausedPromise = new Promise<void>((r) => {
        pausedResolve = r;
      });
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      const origFindByIdentity = h.forwarderRepository.findOrderByIdentity.bind(
        h.forwarderRepository,
      );
      vi.spyOn(h.forwarderRepository, "findOrderByIdentity").mockImplementation(
        async (platformCode, externalOrderId) => {
          findIdentityCalls += 1;
          if (findIdentityCalls === 2) {
            pausedResolve();
            await gate;
          }
          return origFindByIdentity(platformCode, externalOrderId);
        },
      );

      const rebroadcastPromise = h.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r15d-bcast2-mixed",
      );
      await pausedPromise;
      await h.presenceController.setOffline(
        idA,
        {
          platformCode: "forwarder_sandbox",
          expectedAccountId: h.boundA.data.accountId,
          expectedBindingEpoch: h.boundA.data.bindingEpoch,
        },
        undefined,
        "req-r15d-setoff-mixed",
      );
      releaseGate();

      const res = await rebroadcastPromise;
      expect(res.candidateDriverIds).toEqual([driverB]);
      expect(
        (
          h.storedOrders.get(h.ingested.mirrorOrderId) as {
            offerEpoch?: number;
          }
        ).offerEpoch,
      ).toBe(2);
    }

    // Case 3: Positive control — stays online -> returns [driverA] and writes epoch 2
    {
      const h = await setupR15DHarness("r15d-online");
      const res = await h.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r15d-bcast2-online",
      );
      expect(res.candidateDriverIds).toEqual([driverA]);
      expect(
        (
          h.storedOrders.get(h.ingested.mirrorOrderId) as {
            offerEpoch?: number;
          }
        ).offerEpoch,
      ).toBe(2);
    }
  });

  it("emits offerEpoch on task views, validates expectedOfferEpoch on accept/reject (409 on stale round), and resets nativeStatus on re-broadcast (R15-E)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();
    const { forwarderRepository } = createR12EClaimRaceHarness();
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const vehicleEligibilityService = new VehicleEligibilityService(
      regulatoryRegistryService,
      auditNotificationService,
    );
    const sandboxAdapter = new SandboxAdapter();
    const forwarderService = new ForwarderService(
      regulatoryRegistryService,
      auditNotificationService,
      [sandboxAdapter],
      forwarderRepository,
      undefined,
      vehicleEligibilityService,
    );
    await forwarderService.onModuleInit();
    const presenceService = new PlatformPresenceService(
      undefined,
      forwarderService,
      undefined,
      sandboxAdapter,
    );
    const presenceController = new PlatformPresenceController(
      presenceService,
      auditNotificationService,
    );
    const controller = new ForwarderController(
      forwarderService,
      auditNotificationService,
      regulatoryRegistryService,
      presenceService,
    );

    const bound = await presenceController.bindAccount(
      idA,
      { platformCode: "forwarder_sandbox" },
      undefined,
      "req-r15e-bind",
    );
    await presenceController.setOnline(
      idA,
      {
        platformCode: "forwarder_sandbox",
        tokenExpiresAt: validExpiry,
        expectedAccountId: bound.data.accountId,
        expectedBindingEpoch: bound.data.bindingEpoch,
      },
      undefined,
      "req-r15e-on",
    );

    const ingested = await forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId: "r15e-round-binding",
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
      },
      "req-r15e-ing",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r15e-b1",
    );

    const list1 = await controller.listDriverTaskViews(
      idA,
      undefined,
      "req-r15e-list1",
    );
    const view1 = list1.data.items.find(
      (item) => item.taskId === ingested.mirrorOrderId,
    ) as (typeof list1.data.items)[number] & { offerEpoch?: number | null };
    expect(view1?.offerEpoch).toBe(1);

    // Round 1 accept -> syncNativeStatus(lost_race, new pickup) -> Round 2 re-broadcast
    const accept1 = await controller.acceptForwardedOrder(
      ingested.mirrorOrderId,
      idA,
      { expectedOfferEpoch: 1 } as never,
      "req-r15e-acc1",
    );
    expect(accept1.data.outcome).toBe("accept_pending");

    await forwarderService.syncNativeStatus(
      ingested.mirrorOrderId,
      {
        nativeStatus: "lost_race",
        payload: { pickupSummary: "第二輪上車點" },
      },
      "req-r15e-sync-lost",
    );
    await forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: [driverA] },
      "req-r15e-b2",
    );

    const list2 = await controller.listDriverTaskViews(
      idA,
      undefined,
      "req-r15e-list2",
    );
    const view2 = list2.data.items.find(
      (item) => item.taskId === ingested.mirrorOrderId,
    ) as (typeof list2.data.items)[number] & { offerEpoch?: number | null };
    expect(view2?.offerEpoch).toBe(2);
    expect(view2?.localStatus).toBe("broadcasted");
    expect(view2?.nativeStatus).toBeNull();
    expect(view2?.pickupSummary).toBe("第二輪上車點");
    expect(
      view2?.availableActions?.find((a) => a.action === "accept")?.enabled,
    ).toBe(true);

    const detail2 = await controller.getDriverTaskView(
      ingested.mirrorOrderId,
      idA,
      undefined,
      "req-r15e-det2",
    );
    const detail2View = detail2.data as typeof detail2.data & {
      offerEpoch?: number | null;
    };
    expect(detail2View.offerEpoch).toBe(2);
    expect(detail2View.nativeStatus).toBeNull();

    // Stale expectedOfferEpoch: 1 on reject and accept must throw 409 FORWARDED_OFFER_SUPERSEDED without mutating epoch 2
    await expect(
      controller.rejectForwardedOrder(
        ingested.mirrorOrderId,
        idA,
        { reason: "declined", expectedOfferEpoch: 1 } as never,
        "req-r15e-stale-rej",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    await expect(
      controller.acceptForwardedOrder(
        ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r15e-stale-acc",
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "FORWARDED_OFFER_SUPERSEDED",
    });
    expect(
      forwarderService.getDriverActionAudit(
        ingested.mirrorOrderId,
        driverA,
        "reject",
        2,
      ),
    ).toBeNull();

    // Matching expectedOfferEpoch: 2 succeeds cleanly
    const reject2 = await controller.rejectForwardedOrder(
      ingested.mirrorOrderId,
      idA,
      { reason: "declined", expectedOfferEpoch: 2 } as never,
      "req-r15e-ok-rej",
    );
    expect(reject2.data.outcome).toBe("rejected");
    expect(
      forwarderService.getDriverActionAudit(
        ingested.mirrorOrderId,
        driverA,
        "reject",
        2,
      )?.offerEpoch,
    ).toBe(2);
  });

  it("keeps broadcastOrder presence, matching suppression, offerEpoch, and persistence consistent across final prepareMatchingSuppressions and TX locks (R16-D)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const idB: BootstrapRequestIdentity = {
      ...driverIdentity(driverB),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const setupR16DHarness = async (externalOrderId: string) => {
      const { storedOrders, forwarderRepository } =
        createR12EClaimRaceHarness();
      const auditNotificationService = new AuditNotificationService();
      let persistedSuppressions: Array<Record<string, unknown>> = [];
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async (targetDriverId?: string) =>
            targetDriverId
              ? persistedSuppressions.filter(
                  (row) => row.driver_id === targetDriverId,
                )
              : [...persistedSuppressions],
        } as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );

      const bindOnline = async (id: BootstrapRequestIdentity) => {
        const bound = await presenceController.bindAccount(
          id,
          { platformCode: "forwarder_sandbox" },
          undefined,
          `req-r16d-bind-${id.actorId}-${externalOrderId}`,
        );
        await presenceController.setOnline(
          id,
          {
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: validExpiry,
            expectedAccountId: bound.data.accountId,
            expectedBindingEpoch: bound.data.bindingEpoch,
          },
          undefined,
          `req-r16d-on-${id.actorId}-${externalOrderId}`,
        );
        return bound;
      };
      const boundA = await bindOnline(idA);
      await bindOnline(idB);

      const ingested = await forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId,
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        `req-r16d-ing-${externalOrderId}`,
      );
      await forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        `req-r16d-bcast1-${externalOrderId}`,
      );

      return {
        storedOrders,
        forwarderRepository,
        regulatoryRegistryService,
        forwarderService,
        presenceController,
        boundA,
        ingested,
        setSuppressions: (rows: Array<Record<string, unknown>>) => {
          persistedSuppressions = rows;
        },
      };
    };

    // Case 1: Single candidate [driverA] -> on 2nd broadcastOrder's 3rd prepareMatchingSuppressions, setOffline(driverA) completes first -> 400 & offerEpoch stays 1
    {
      const h = await setupR16DHarness("r16d-single-offline");
      let prepCallsInSecondBroadcast = 0;
      const origPrepare =
        h.regulatoryRegistryService.prepareMatchingSuppressions.bind(
          h.regulatoryRegistryService,
        );
      vi.spyOn(
        h.regulatoryRegistryService,
        "prepareMatchingSuppressions",
      ).mockImplementation(async (driverId?: string) => {
        prepCallsInSecondBroadcast += 1;
        if (prepCallsInSecondBroadcast === 3) {
          await h.presenceController.setOffline(
            idA,
            {
              platformCode: "forwarder_sandbox",
              expectedAccountId: h.boundA.data.accountId,
              expectedBindingEpoch: h.boundA.data.bindingEpoch,
            },
            undefined,
            "req-r16d-setoff-1",
          );
        }
        return origPrepare(driverId);
      });

      await expect(
        h.forwarderService.broadcastOrder(
          h.ingested.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          "req-r16d-bcast2-single",
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      const stored = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        offerEpoch?: number;
        candidateDriverIds?: string[];
      };
      expect(stored.offerEpoch).toBe(1);
      expect(stored.candidateDriverIds).toEqual([driverA]);
    }

    // Case 2: Mixed candidates [driverA, driverB] -> 3rd prepareMatchingSuppressions completes setOffline(driverA) -> epoch 2 only keeps [driverB]
    {
      const h = await setupR16DHarness("r16d-mixed-offline");
      let prepCallsInSecondBroadcast = 0;
      const origPrepare =
        h.regulatoryRegistryService.prepareMatchingSuppressions.bind(
          h.regulatoryRegistryService,
        );
      vi.spyOn(
        h.regulatoryRegistryService,
        "prepareMatchingSuppressions",
      ).mockImplementation(async (driverId?: string) => {
        prepCallsInSecondBroadcast += 1;
        if (prepCallsInSecondBroadcast === 3) {
          await h.presenceController.setOffline(
            idA,
            {
              platformCode: "forwarder_sandbox",
              expectedAccountId: h.boundA.data.accountId,
              expectedBindingEpoch: h.boundA.data.bindingEpoch,
            },
            undefined,
            "req-r16d-setoff-2",
          );
        }
        return origPrepare(driverId);
      });

      const res = await h.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r16d-bcast2-mixed",
      );
      expect(res.candidateDriverIds).toEqual([driverB]);
      const stored = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        offerEpoch?: number;
        candidateDriverIds?: string[];
      };
      expect(stored.offerEpoch).toBe(2);
      expect(stored.candidateDriverIds).toEqual([driverB]);
    }

    // Case 3: Positive always-online control -> writes epoch 2 with [driverA, driverB]
    {
      const h = await setupR16DHarness("r16d-online-both");
      const res = await h.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r16d-bcast2-online",
      );
      expect(res.candidateDriverIds).toEqual([driverA, driverB]);
      expect(
        (
          h.storedOrders.get(h.ingested.mirrorOrderId) as {
            offerEpoch?: number;
          }
        ).offerEpoch,
      ).toBe(2);
    }

    // Case 4: Same-bucket suppression activates right before/during final presence check -> single fails 400 (epoch 1), mixed keeps [driverB]
    {
      const hSingle = await setupR16DHarness("r16d-supp-single");
      let prepCallsSingle = 0;
      const origPrepareSingle =
        hSingle.regulatoryRegistryService.prepareMatchingSuppressions.bind(
          hSingle.regulatoryRegistryService,
        );
      vi.spyOn(
        hSingle.regulatoryRegistryService,
        "prepareMatchingSuppressions",
      ).mockImplementation(async (driverId?: string) => {
        prepCallsSingle += 1;
        if (prepCallsSingle === 3) {
          hSingle.setSuppressions([
            {
              source_incident_id: "inc-r16d-1",
              driver_id: driverA,
              active: true,
              reason_code: "DISPATCH_HOLD",
              expires_at: validExpiry,
              lifted_at: null,
              updated_at: new Date().toISOString(),
              record: {
                sourceIncidentId: "inc-r16d-1",
                driverId: driverA,
                active: true,
                reasonCode: "DISPATCH_HOLD",
                platformCode: "forwarder_sandbox",
                serviceBucket: "business_dispatch",
                expiresAt: validExpiry,
                liftedAt: null,
              },
            },
          ]);
        }
        return origPrepareSingle(driverId);
      });
      await expect(
        hSingle.forwarderService.broadcastOrder(
          hSingle.ingested.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          "req-r16d-bcast2-supp-single",
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      expect(
        (
          hSingle.storedOrders.get(hSingle.ingested.mirrorOrderId) as {
            offerEpoch?: number;
          }
        ).offerEpoch,
      ).toBe(1);

      const hMixed = await setupR16DHarness("r16d-supp-mixed");
      let prepCallsMixed = 0;
      const origPrepareMixed =
        hMixed.regulatoryRegistryService.prepareMatchingSuppressions.bind(
          hMixed.regulatoryRegistryService,
        );
      vi.spyOn(
        hMixed.regulatoryRegistryService,
        "prepareMatchingSuppressions",
      ).mockImplementation(async (driverId?: string) => {
        prepCallsMixed += 1;
        if (prepCallsMixed === 3) {
          hMixed.setSuppressions([
            {
              source_incident_id: "inc-r16d-2",
              driver_id: driverA,
              active: true,
              reason_code: "DISPATCH_HOLD",
              expires_at: validExpiry,
              lifted_at: null,
              updated_at: new Date().toISOString(),
              record: {
                sourceIncidentId: "inc-r16d-2",
                driverId: driverA,
                active: true,
                reasonCode: "DISPATCH_HOLD",
                platformCode: "forwarder_sandbox",
                serviceBucket: "business_dispatch",
                expiresAt: validExpiry,
                liftedAt: null,
              },
            },
          ]);
        }
        return origPrepareMixed(driverId);
      });
      const resMixed = await hMixed.forwarderService.broadcastOrder(
        hMixed.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA, driverB] },
        "req-r16d-bcast2-supp-mixed",
      );
      expect(resMixed.candidateDriverIds).toEqual([driverB]);
      expect(
        (
          hMixed.storedOrders.get(hMixed.ingested.mirrorOrderId) as {
            offerEpoch?: number;
          }
        ).offerEpoch,
      ).toBe(2);
    }

    // Case 5: Different-bucket (standard_taxi) suppression control on business_dispatch order -> driverA remains eligible & receives epoch 2
    {
      const h = await setupR16DHarness("r16d-diff-bucket");
      h.setSuppressions([
        {
          source_incident_id: "inc-r16d-diff",
          driver_id: driverA,
          active: true,
          reason_code: "DISPATCH_HOLD",
          expires_at: validExpiry,
          lifted_at: null,
          updated_at: new Date().toISOString(),
          record: {
            sourceIncidentId: "inc-r16d-diff",
            driverId: driverA,
            active: true,
            reasonCode: "DISPATCH_HOLD",
            platformCode: "forwarder_sandbox",
            serviceBucket: "standard_taxi",
            expiresAt: validExpiry,
            liftedAt: null,
          },
        },
      ]);
      const res = await h.forwarderService.broadcastOrder(
        h.ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r16d-bcast2-diff-bucket",
      );
      expect(res.candidateDriverIds).toEqual([driverA]);
      expect(
        (
          h.storedOrders.get(h.ingested.mirrorOrderId) as {
            offerEpoch?: number;
          }
        ).offerEpoch,
      ).toBe(2);
    }

    // Case 6: Transactional PG-path test verifying driver -> presence -> order lock order + atomic persistChanges on executor
    {
      const storedOrders = new Map<string, Record<string, unknown>>();
      const txLog: string[] = [];
      const executeQuery = async (sql: string, params?: unknown[]) => {
        if (
          sql.includes("reg.phase1_registry_drivers") &&
          sql.includes("FOR UPDATE")
        ) {
          txLog.push(`lock:driver:${String(params?.[0])}`);
          return { rows: [{ driver_id: String(params?.[0]) }], rowCount: 1 };
        }
        if (sql.includes("ops.phase1_driver_matching_suppressions")) {
          txLog.push("read:suppressions");
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          txLog.push("write:order");
          const mirrorOrderId = String(params?.[0]);
          const incoming = JSON.parse(String(params?.[6])) as Record<
            string,
            unknown
          >;
          storedOrders.set(mirrorOrderId, incoming);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          txLog.push("write:adapter_health");
          return { rows: [], rowCount: 1 };
        }
        if (
          sql.includes("ops.phase1_forwarded_orders") &&
          sql.includes("FOR UPDATE")
        ) {
          txLog.push("lock:order");
        }
        const handled = handleForwardedOrderClaimAndReadbackQuery(sql, params, {
          get: (id) => storedOrders.get(id),
          set: (id, rec) => storedOrders.set(id, rec),
          values: () => storedOrders.values(),
        });
        return handled ?? { rows: [], rowCount: 0 };
      };
      const dbStub = {
        isEnabled: () => true,
        query: vi.fn(executeQuery),
        connect: vi.fn(async () => ({
          query: vi.fn(async (sql: string, params?: unknown[]) => {
            if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
              txLog.push(`tx:${sql}`);
              return { rows: [], rowCount: 0 };
            }
            return executeQuery(sql, params);
          }),
          release: vi.fn(() => {
            txLog.push("tx:release");
          }),
        })),
      };
      const forwarderRepository = new ForwarderRepository(dbStub as never);
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async (
            _driverId?: string,
            executor?: {
              query: (sql: string, params?: unknown[]) => Promise<unknown>;
            },
          ) => {
            if (executor) {
              await executor.query(
                "SELECT source_incident_id FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
                [driverA],
              );
            }
            return [];
          },
          lockDriverMatchingAuthority: async (
            driverId: string,
            executor: {
              query: (sql: string, params?: unknown[]) => Promise<unknown>;
            },
          ) => {
            await executor.query(
              "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
              [driverId],
            );
            await executor.query(
              "SELECT source_incident_id FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
              [driverId],
            );
            return [];
          },
        } as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const bound = await presenceController.bindAccount(
        idA,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r16d-tx-bind",
      );
      await presenceController.setOnline(
        idA,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        "req-r16d-tx-on",
      );
      const ingested = await forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "r16d-tx-order",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "business_dispatch",
          },
        },
        "req-r16d-tx-ing",
      );
      txLog.length = 0;
      const bcast = await forwarderService.broadcastOrder(
        ingested.mirrorOrderId,
        { candidateDriverIds: [driverA] },
        "req-r16d-tx-bcast",
      );
      expect(bcast.candidateDriverIds).toEqual([driverA]);
      expect(txLog.indexOf("tx:BEGIN")).toBeGreaterThanOrEqual(0);
      expect(txLog.indexOf("tx:BEGIN")).toBeLessThan(
        txLog.indexOf(`lock:driver:${driverA}`),
      );
      expect(txLog.indexOf(`lock:driver:${driverA}`)).toBeLessThan(
        txLog.indexOf("lock:order"),
      );
      expect(txLog.indexOf("lock:order")).toBeLessThan(
        txLog.indexOf("write:order"),
      );
      expect(txLog.indexOf("write:order")).toBeLessThan(
        txLog.indexOf("tx:COMMIT"),
      );
    }
  });

  it("reuses ambient transaction client across ForwarderRepository, PlatformPresenceRepository, and DriverLeaveRepository without exhausting max=1 pg Pool (R16-A)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();

    const runR16AScenario = async (options: {
      max: number;
      activeLeave?: boolean;
      externalOrderId: string;
    }) => {
      const storedOrders = new Map<string, Record<string, unknown>>();
      const storedPresence = new Map<string, Record<string, unknown>>();
      const storedLeaves: Array<Record<string, unknown>> = [];
      const txLog: string[] = [];
      let inTxDepth = 0;
      let inTxWaitingObserved = 0;
      let poolRef: Pool | null = null;

      const executeSql = (sql: string, params?: unknown[]) => {
        if (poolRef && inTxDepth > 0) {
          inTxWaitingObserved = Math.max(
            inTxWaitingObserved,
            poolRef.waitingCount,
          );
        }
        const trimmed = sql.trim();
        if (
          /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT)/i.test(
            trimmed,
          )
        ) {
          const verb = trimmed.split(/\s+/)[0]!.toUpperCase();
          if (verb === "BEGIN") {
            inTxDepth += 1;
          } else if (verb === "COMMIT" || verb === "ROLLBACK") {
            inTxDepth = Math.max(0, inTxDepth - 1);
          }
          txLog.push(`tx:${verb}`);
          return { rows: [], rowCount: 0, command: verb };
        }
        if (
          sql.includes("reg.phase1_registry_drivers") &&
          sql.includes("FOR UPDATE")
        ) {
          txLog.push("lock:driver");
          return { rows: [{ driver_id: driverA }], rowCount: 1 };
        }
        if (sql.includes("ops.phase1_driver_matching_suppressions")) {
          if (sql.includes("EXISTS (")) {
            return { rows: [{ held: false }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("ops.phase1_driver_leave_requests")) {
          txLog.push("read:leave");
          return {
            rows: storedLeaves.map((leave) => ({ record: leave })),
            rowCount: storedLeaves.length,
          };
        }
        if (sql.includes("ops.phase1_platform_presence")) {
          if (sql.includes("INSERT INTO ops.phase1_platform_presence")) {
            const pDriverId = String(params?.[0]);
            const pPlatformCode = String(params?.[1]);
            const existing = storedPresence.get(
              `${pDriverId}:${pPlatformCode}`,
            );
            if (
              sql.includes(
                "WHERE ops.phase1_platform_presence.account_id IS NULL",
              ) &&
              existing &&
              typeof existing.account_id === "string" &&
              existing.account_id.trim() !== ""
            ) {
              return { rows: [], rowCount: 0 };
            }
            const rawJson = params?.[10];
            const parsedRecord =
              typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
            const row = {
              driver_id: pDriverId,
              platform_code: pPlatformCode,
              account_id: params?.[2] ?? null,
              online_status: String(params?.[3] ?? "offline"),
              eligibility: String(params?.[4] ?? "pending"),
              token_expires_at: params?.[5] ?? null,
              reauth_required: Boolean(params?.[6]),
              last_online_at: params?.[7] ?? null,
              last_offline_at: params?.[8] ?? null,
              last_heartbeat_at: params?.[9] ?? null,
              updated_at: new Date().toISOString(),
              record: parsedRecord,
            };
            storedPresence.set(`${pDriverId}:${pPlatformCode}`, row);
            return { rows: [row], rowCount: 1 };
          }
          if (sql.includes("UPDATE ops.phase1_platform_presence")) {
            const pDriverId = String(params?.[0]);
            const pPlatformCode = String(params?.[1]);
            const existing = storedPresence.get(
              `${pDriverId}:${pPlatformCode}`,
            );
            if (!existing) {
              return { rows: [], rowCount: 0 };
            }
            const nextStatus = sql.includes("online_status = 'online'")
              ? "online"
              : sql.includes("online_status = 'offline'")
                ? "offline"
                : sql.includes("online_status = 'busy'")
                  ? "busy"
                  : String(existing.online_status);
            const hasExplicitExpiry = params && params.length >= 9;
            const nextTokenExpiry = hasExplicitExpiry
              ? params[3]
              : existing.token_expires_at;
            const nextReauthRequired = hasExplicitExpiry
              ? Boolean(params[4])
              : Boolean(existing.reauth_required);
            const nextOnlineAt = hasExplicitExpiry
              ? params[5]
              : existing.last_online_at;
            const existingRec =
              typeof existing.record === "string"
                ? (JSON.parse(existing.record) as Record<string, unknown>)
                : { ...(existing.record as Record<string, unknown>) };
            const updatedRow = {
              ...existing,
              online_status: nextStatus,
              token_expires_at: nextTokenExpiry,
              reauth_required: nextReauthRequired,
              last_online_at: nextOnlineAt ?? existing.last_online_at,
              last_heartbeat_at: nextOnlineAt ?? existing.last_heartbeat_at,
              updated_at: new Date().toISOString(),
              record: {
                ...existingRec,
                status: nextStatus,
                reauthRequired: nextReauthRequired,
                tokenExpiresAt: nextTokenExpiry
                  ? nextTokenExpiry instanceof Date
                    ? nextTokenExpiry.toISOString()
                    : String(nextTokenExpiry)
                  : null,
              },
            };
            storedPresence.set(`${pDriverId}:${pPlatformCode}`, updatedRow);
            return { rows: [updatedRow], rowCount: 1 };
          }
          if (sql.includes("SELECT driver_id, platform_code")) {
            if (sql.includes("FOR UPDATE")) {
              txLog.push("lock:presence");
            }
            const pDriverId = String(params?.[0]);
            const rows = [...storedPresence.values()].filter(
              (row) => row.driver_id === pDriverId,
            );
            return { rows, rowCount: rows.length };
          }
        }
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          const mirrorOrderId = String(params?.[0]);
          const incoming = JSON.parse(String(params?.[6])) as Record<
            string,
            unknown
          >;
          storedOrders.set(mirrorOrderId, incoming);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          return { rows: [], rowCount: 1 };
        }
        if (
          sql.includes("ops.phase1_forwarded_orders") &&
          sql.includes("FOR UPDATE")
        ) {
          txLog.push("lock:order");
        } else if (sql.includes("'state', 'dispatched'")) {
          txLog.push("cas:dispatched");
        }
        const handled = handleForwardedOrderClaimAndReadbackQuery(sql, params, {
          get: (id) => storedOrders.get(id),
          set: (id, rec) => storedOrders.set(id, rec),
          values: () => storedOrders.values(),
        });
        return handled ?? { rows: [], rowCount: 0 };
      };

      class MockPgClient extends EventEmitter {
        connect(cb?: (err?: Error | null) => void) {
          queueMicrotask(() => cb?.(null));
        }
        query(
          textOrConfig: string | { text: string; values?: unknown[] },
          valuesOrCb?: unknown[] | ((err: Error | null, res?: unknown) => void),
          maybeCb?: (err: Error | null, res?: unknown) => void,
        ) {
          const sql =
            typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
          const values = Array.isArray(valuesOrCb)
            ? valuesOrCb
            : typeof textOrConfig === "object"
              ? textOrConfig.values
              : undefined;
          const cb = typeof valuesOrCb === "function" ? valuesOrCb : maybeCb;
          const promise = new Promise((resolve) => {
            setImmediate(() => {
              resolve(executeSql(sql, values));
            });
          });
          if (cb) {
            promise.then(
              (res) => cb(null, res),
              (err) => cb(err as Error),
            );
            return undefined;
          }
          return promise;
        }
        end(cb?: (err?: Error | null) => void) {
          queueMicrotask(() => cb?.(null));
        }
      }

      const pool = new Pool({
        max: options.max,
        connectionTimeoutMillis: 250,
        Client: MockPgClient as never,
      });
      poolRef = pool;
      const waitSampler = setInterval(() => {
        if (inTxDepth > 0) {
          inTxWaitingObserved = Math.max(
            inTxWaitingObserved,
            pool.waitingCount,
          );
        }
      }, 5);
      const databaseService = new DatabaseService(pool);
      const forwarderRepository = new ForwarderRepository(databaseService);
      const presenceRepository = new PlatformPresenceRepository(
        databaseService,
      );
      const driverLeaveRepository = new DriverLeaveRepository(databaseService);
      const driverLeaveService = new DriverLeaveService(driverLeaveRepository);
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async (
            _driverId?: string,
            executor?: {
              query: (sql: string, params?: unknown[]) => Promise<unknown>;
            },
          ) => {
            if (executor) {
              await executor.query(
                "SELECT source_incident_id FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
                [driverA],
              );
            }
            return [];
          },
          lockDriverMatchingAuthority: async (
            driverId: string,
            executor: {
              query: (sql: string, params?: unknown[]) => Promise<unknown>;
            },
          ) => {
            await executor.query(
              "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
              [driverId],
            );
            await executor.query(
              "SELECT source_incident_id FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
              [driverId],
            );
            return [];
          },
        } as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi
        .spyOn(sandboxAdapter, "accept")
        .mockImplementation(async (input) => {
          txLog.push("adapter:accept");
          return SandboxAdapter.prototype.accept.call(sandboxAdapter, input);
        });
      const seededMirrorOrderId = `FWD-r16a-${options.externalOrderId}`;
      const nowIso = new Date().toISOString();
      storedOrders.set(seededMirrorOrderId, {
        mirrorOrderId: seededMirrorOrderId,
        platformCode: "forwarder_sandbox",
        externalOrderId: options.externalOrderId,
        dispatchSemantics: "competitive_broadcast",
        status: "broadcasted",
        offerEpoch: 1,
        candidateDriverIds: [driverA],
        acceptedDriverId: null,
        lastNativeStatus: null,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
        authoritativeSnapshot: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
        financeContext: {
          fareAuthority: "external_platform",
          settlementAuthority: "external_platform",
          driverPayoutAuthority: "external_platform",
          localLedgerMode: "shadow_only",
        },
        manualFallback: {
          required: false,
          reason: null,
          requestedAt: null,
          requestedBy: null,
          notes: null,
        },
        lastSyncError: null,
        reconciliationJob: null,
        acceptRelayClaim: null,
        acceptRelayClaims: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        presenceRepository,
        forwarderService,
        driverLeaveService,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );

      try {
        const bound = await presenceController.bindAccount(
          idA,
          { platformCode: "forwarder_sandbox" },
          undefined,
          `req-r16a-bind-${options.externalOrderId}`,
        );
        await presenceController.setOnline(
          idA,
          {
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: validExpiry,
            expectedAccountId: bound.data.accountId,
            expectedBindingEpoch: bound.data.bindingEpoch,
          },
          undefined,
          `req-r16a-on-${options.externalOrderId}`,
        );

        if (options.activeLeave) {
          storedLeaves.push({
            leaveId: "leave-r16a-active",
            driverId: driverA,
            status: "approved",
            startTime: new Date(Date.now() - 60_000).toISOString(),
            endTime: new Date(Date.now() + 60 * 60_000).toISOString(),
            createdAt: new Date().toISOString(),
          });
        }

        txLog.length = 0;
        inTxDepth = 0;
        inTxWaitingObserved = 0;
        const result = await controller.acceptForwardedOrder(
          seededMirrorOrderId,
          idA,
          {},
          `req-r16a-acc-${options.externalOrderId}`,
        );
        return {
          result,
          acceptCalls: acceptSpy.mock.calls.length,
          txLog,
          inTxWaitingObserved,
        };
      } finally {
        clearInterval(waitSampler);
        await databaseService.onModuleDestroy();
      }
    };

    // Case 1: max=1 pool, online, no leave, no incident -> succeeds without pool exhaustion, COMMIT before adapter.accept
    const max1Res = await runR16AScenario({
      max: 1,
      activeLeave: false,
      externalOrderId: "r16a-max1-ok",
    });
    expect(max1Res.result.data.outcome).toBe("accept_pending");
    expect(max1Res.acceptCalls).toBe(1);
    expect(max1Res.inTxWaitingObserved).toBe(0);
    expect(max1Res.txLog.indexOf("tx:COMMIT")).toBeGreaterThan(-1);
    expect(max1Res.txLog.indexOf("tx:COMMIT")).toBeLessThan(
      max1Res.txLog.indexOf("adapter:accept"),
    );

    // Case 2: max=1 pool with active approved leave -> blocked with 403 ACTION_NOT_AUTHORIZED and 0 adapter dispatches
    await expect(
      runR16AScenario({
        max: 1,
        activeLeave: true,
        externalOrderId: "r16a-max1-leave",
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "ACTION_NOT_AUTHORIZED",
    });

    // Case 3: max=2 pool positive control -> succeeds with 1 accept_pending dispatch
    const max2Res = await runR16AScenario({
      max: 2,
      activeLeave: false,
      externalOrderId: "r16a-max2-ok",
    });
    expect(max2Res.result.data.outcome).toBe("accept_pending");
    expect(max2Res.acceptCalls).toBe(1);
  });

  const setupR16MultiInstanceHarness = async (
    externalOrderId: string,
    candidateDrivers: string[] = ["drv-demo-001"],
    serviceBucket: "standard_taxi" | "business_dispatch" = "standard_taxi",
  ) => {
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();
    const { storedOrders, forwarderRepository } = createR12EClaimRaceHarness();
    const auditNotificationService = new AuditNotificationService();
    const regulatoryRegistryService = new RegulatoryRegistryService(
      undefined,
      auditNotificationService,
      new DriverProfileService(auditNotificationService),
      {
        isEnabled: () => true,
        loadDriverMatchingSuppressions: async () => [],
      } as never,
    );
    const vehicleEligibilityService = new VehicleEligibilityService(
      regulatoryRegistryService,
      auditNotificationService,
    );
    const sharedPresenceMemory = new Map<
      string,
      Map<string, Record<string, unknown>>
    >();

    const createInstance = async () => {
      const sandboxAdapter = new SandboxAdapter();
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
        undefined,
        serviceBucket === "business_dispatch"
          ? undefined
          : vehicleEligibilityService,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        undefined,
        forwarderService,
        undefined,
        sandboxAdapter,
      );
      (
        presenceService as unknown as {
          memory: Map<string, Map<string, Record<string, unknown>>>;
        }
      ).memory = sharedPresenceMemory;
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );
      return {
        sandboxAdapter,
        forwarderService,
        presenceService,
        presenceController,
        controller,
      };
    };

    const writer = await createInstance();
    const peer = await createInstance();
    const boundByDriver = new Map<
      string,
      Awaited<ReturnType<PlatformPresenceController["bindAccount"]>>
    >();
    for (const targetDriverId of candidateDrivers) {
      const targetIdentity: BootstrapRequestIdentity = {
        ...driverIdentity(targetDriverId),
        scopes: ["dispatch:read", "driver:read", "driver:write"],
      };
      const bound = await writer.presenceController.bindAccount(
        targetIdentity,
        { platformCode: "forwarder_sandbox" },
        undefined,
        `req-r16-bind-${targetDriverId}-${externalOrderId}`,
      );
      await writer.presenceController.setOnline(
        targetIdentity,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: bound.data.accountId,
          expectedBindingEpoch: bound.data.bindingEpoch,
        },
        undefined,
        `req-r16-on-${targetDriverId}-${externalOrderId}`,
      );
      boundByDriver.set(targetDriverId, bound);
    }

    const ingested = await writer.forwarderService.ingestExternalOrder(
      {
        ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
        externalOrderId,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket,
        },
      },
      `req-r16-ing-${externalOrderId}`,
    );
    await writer.forwarderService.broadcastOrder(
      ingested.mirrorOrderId,
      { candidateDriverIds: candidateDrivers },
      `req-r16-bcast-${externalOrderId}`,
    );
    return {
      storedOrders,
      forwarderRepository,
      auditNotificationService,
      writer,
      peer,
      boundByDriver,
      bound: boundByDriver.get(candidateDrivers[0]!)!,
      ingested,
    };
  };

  it("discovers order by mirrorOrderId on cold peer during syncNativeStatus(cancelled_by_platform) while keeping unknown IDs 404 (R16-F)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    // Case 1: Cold peer (never called GET) syncs cancelled_by_platform -> writer sees instruction & 0 dispatches
    {
      const h = await setupR16MultiInstanceHarness("r16f-cold-peer");
      const acceptSpy = vi.spyOn(h.writer.sandboxAdapter, "accept");

      const syncRes = await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "cancelled_by_platform" },
        "req-r16f-cold-sync",
      );
      expect(syncRes.data.status).toBe("cancelled_by_platform");

      const writerDetail = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        "req-r16f-writer-detail",
      );
      expect(writerDetail.data.localStatus).toBe("cancelled_by_platform");
      expect(writerDetail.data.driverActionState).toBe("read_only");
      expect(writerDetail.data.allowedActions).toEqual([]);
      expect(writerDetail.data.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "cancelled_by_platform",
            taskId: h.ingested.mirrorOrderId,
          }),
        ]),
      );

      await expect(
        h.writer.controller.acceptForwardedOrder(
          h.ingested.mirrorOrderId,
          idA,
          {},
          "req-r16f-accept-after-cancel",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(acceptSpy).not.toHaveBeenCalled();

      // Unknown ID still returns 404 FORWARDED_ORDER_NOT_FOUND
      await expect(
        h.peer.controller.syncNativeStatus(
          "FWD-unknown-r16f",
          { nativeStatus: "cancelled_by_platform" },
          "req-r16f-unknown",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "FORWARDED_ORDER_NOT_FOUND",
      });
    }

    // Case 2: Controls (warmed peer and writer syncNativeStatus)
    for (const mode of ["warm_peer", "writer"] as const) {
      const h = await setupR16MultiInstanceHarness(`r16f-${mode}`);
      const acceptSpy = vi.spyOn(h.writer.sandboxAdapter, "accept");
      if (mode === "warm_peer") {
        await h.peer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-r16f-warm-get",
        );
      }
      const targetController =
        mode === "warm_peer" ? h.peer.controller : h.writer.controller;
      const syncRes = await targetController.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "cancelled_by_platform" },
        `req-r16f-sync-${mode}`,
      );
      expect(syncRes.data.status).toBe("cancelled_by_platform");
      const view = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        `req-r16f-get-${mode}`,
      );
      expect(view.data.opsInstructions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "cancelled_by_platform" }),
        ]),
      );
      expect(acceptSpy).not.toHaveBeenCalled();
    }
  });

  it("attributes acceptedDriverId, accept audit, actionReceipt, and visible trip when syncNativeStatus(confirmed_by_platform) lands while adapter.accept return is blocked, without overwriting lost_race/cancelled_by_platform (R16-C)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    for (const syncCaller of ["writer", "warm_peer", "cold_peer"] as const) {
      const h = await setupR16MultiInstanceHarness(
        `r16c-confirm-${syncCaller}`,
      );
      if (syncCaller === "warm_peer") {
        await h.peer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          `req-r16c-warm-${syncCaller}`,
        );
      }

      let adapterExecutedResolve!: () => void;
      const adapterExecuted = new Promise<void>((r) => {
        adapterExecutedResolve = r;
      });
      let releaseReturn!: () => void;
      const returnGate = new Promise<void>((r) => {
        releaseReturn = r;
      });
      const acceptCalls: string[] = [];
      const origAccept = h.writer.sandboxAdapter.accept.bind(
        h.writer.sandboxAdapter,
      );
      vi.spyOn(h.writer.sandboxAdapter, "accept").mockImplementation(
        async (input) => {
          acceptCalls.push(input.driverId);
          const res = await origAccept(input);
          adapterExecutedResolve();
          await returnGate;
          return res;
        },
      );

      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        `req-r16c-acc-${syncCaller}`,
      );
      await adapterExecuted;

      const syncTarget =
        syncCaller === "writer" ? h.writer.controller : h.peer.controller;
      const syncRes = await syncTarget.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "confirmed_by_platform" },
        `req-r16c-sync-${syncCaller}`,
      );
      expect(syncRes.data.status).toBe("confirmed_by_platform");

      releaseReturn();
      const acceptRes = await acceptPromise;
      expect(acceptCalls).toEqual([driverA]);
      expect(acceptRes.data.outcome).toBe("confirmed_by_platform");
      expect(acceptRes.data.taskView?.localStatus).toBe(
        "confirmed_by_platform",
      );
      expect(acceptRes.data.taskView?.driverActionState).toBe("in_progress");
      expect(acceptRes.data.actionReceipt).toMatchObject({
        status: "completed",
      });
      expect(acceptRes.data.actionReceipt?.auditId).toBeTruthy();

      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        status?: string;
        acceptedDriverId?: string | null;
        driverActionAudits?: Array<{ driverId?: string; action?: string }>;
      };
      expect(persisted.status).toBe("confirmed_by_platform");
      expect(persisted.acceptedDriverId).toBe(driverA);
      expect(persisted.driverActionAudits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ driverId: driverA, action: "accept" }),
        ]),
      );

      for (const reader of [h.writer.controller, h.peer.controller]) {
        const list = await reader.listDriverTaskViews(
          idA,
          undefined,
          `req-r16c-list-${syncCaller}`,
        );
        expect(list.data.items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              taskId: h.ingested.mirrorOrderId,
              localStatus: "confirmed_by_platform",
              driverActionState: "in_progress",
            }),
          ]),
        );
        const detail = await reader.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          `req-r16c-det-${syncCaller}`,
        );
        expect(detail.data.localStatus).toBe("confirmed_by_platform");
      }
    }

    // Control 1: Release adapter.accept first, then syncNativeStatus(confirmed_by_platform)
    {
      const h = await setupR16MultiInstanceHarness("r16c-normal-confirm");
      const acc = await h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r16c-ctrl-acc",
      );
      expect(acc.data.outcome).toBe("accept_pending");
      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "confirmed_by_platform" },
        "req-r16c-ctrl-sync",
      );
      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        acceptedDriverId?: string | null;
      };
      expect(persisted.acceptedDriverId).toBe(driverA);
      const detail = await h.peer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        "req-r16c-ctrl-det",
      );
      expect(detail.data.localStatus).toBe("confirmed_by_platform");
    }

    // Control 2: lost_race and cancelled_by_platform during blocked adapter.accept keep acceptedDriverId: null & remain read-only visible
    for (const terminalStatus of [
      "lost_race",
      "cancelled_by_platform",
    ] as const) {
      const h = await setupR16MultiInstanceHarness(`r16c-${terminalStatus}`);
      let adapterExecutedResolve!: () => void;
      const adapterExecuted = new Promise<void>((r) => {
        adapterExecutedResolve = r;
      });
      let releaseReturn!: () => void;
      const returnGate = new Promise<void>((r) => {
        releaseReturn = r;
      });
      const origAccept = h.writer.sandboxAdapter.accept.bind(
        h.writer.sandboxAdapter,
      );
      vi.spyOn(h.writer.sandboxAdapter, "accept").mockImplementation(
        async (input) => {
          const res = await origAccept(input);
          adapterExecutedResolve();
          await returnGate;
          return res;
        },
      );

      const acceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        `req-r16c-term-acc-${terminalStatus}`,
      );
      await adapterExecuted;

      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: terminalStatus },
        `req-r16c-term-sync-${terminalStatus}`,
      );
      releaseReturn();

      await expect(acceptPromise).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        status?: string;
        acceptedDriverId?: string | null;
      };
      expect(persisted.status).toBe(terminalStatus);
      expect(persisted.acceptedDriverId).toBeNull();

      const list = await h.writer.controller.listDriverTaskViews(
        idA,
        undefined,
        `req-r16c-term-list-${terminalStatus}`,
      );
      expect(list.data.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            taskId: h.ingested.mirrorOrderId,
            localStatus: terminalStatus,
            driverActionState: "read_only",
          }),
        ]),
      );
    }
  });

  it("blocks rejectForwardedOrder with 403 ACTION_NOT_AUTHORIZED when setOffline completes during 3rd findOrderByIdentity while keeping online reject working (R16-B1)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    // Case 1: setOffline completes right before 3rd findOrderByIdentity returns inside rejectForwardedOrder -> 403, candidate kept, 0 audits
    {
      const h = await setupR16MultiInstanceHarness("r16b1-3rd-find");
      let findIdentityCalls = 0;
      const origFindByIdentity = h.forwarderRepository.findOrderByIdentity.bind(
        h.forwarderRepository,
      );
      vi.spyOn(h.forwarderRepository, "findOrderByIdentity").mockImplementation(
        async (platformCode, externalOrderId) => {
          findIdentityCalls += 1;
          if (findIdentityCalls === 3) {
            await h.writer.presenceController.setOffline(
              idA,
              {
                platformCode: "forwarder_sandbox",
                expectedAccountId: h.bound.data.accountId,
                expectedBindingEpoch: h.bound.data.bindingEpoch,
              },
              undefined,
              "req-r16b1-setoff-3rd",
            );
          }
          return origFindByIdentity(platformCode, externalOrderId);
        },
      );

      await expect(
        h.writer.controller.rejectForwardedOrder(
          h.ingested.mirrorOrderId,
          idA,
          { reason: "declined", expectedOfferEpoch: 1 } as never,
          "req-r16b1-rej-3rd",
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });

      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        candidateDriverIds?: string[];
        driverActionAudits?: unknown[];
      };
      expect(persisted.candidateDriverIds).toEqual([driverA]);
      expect(persisted.driverActionAudits ?? []).toHaveLength(0);
      expect(
        h.writer.forwarderService.getDriverActionAudit(
          h.ingested.mirrorOrderId,
          driverA,
          "reject",
          1,
        ),
      ).toBeNull();
    }

    // Case 2: Control — 2nd findOrderByIdentity offline still returns 403 ACTION_NOT_AUTHORIZED
    {
      const h = await setupR16MultiInstanceHarness("r16b1-2nd-find");
      let findIdentityCalls = 0;
      const origFindByIdentity = h.forwarderRepository.findOrderByIdentity.bind(
        h.forwarderRepository,
      );
      vi.spyOn(h.forwarderRepository, "findOrderByIdentity").mockImplementation(
        async (platformCode, externalOrderId) => {
          findIdentityCalls += 1;
          if (findIdentityCalls === 2) {
            await h.writer.presenceController.setOffline(
              idA,
              {
                platformCode: "forwarder_sandbox",
                expectedAccountId: h.bound.data.accountId,
                expectedBindingEpoch: h.bound.data.bindingEpoch,
              },
              undefined,
              "req-r16b1-setoff-2nd",
            );
          }
          return origFindByIdentity(platformCode, externalOrderId);
        },
      );

      await expect(
        h.writer.controller.rejectForwardedOrder(
          h.ingested.mirrorOrderId,
          idA,
          { reason: "declined", expectedOfferEpoch: 1 } as never,
          "req-r16b1-rej-2nd",
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
    }

    // Case 3: Control — continuously online driver rejects cleanly
    {
      const h = await setupR16MultiInstanceHarness("r16b1-online");
      const res = await h.writer.controller.rejectForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { reason: "declined", expectedOfferEpoch: 1 } as never,
        "req-r16b1-rej-ok",
      );
      expect(res.data.outcome).toBe("rejected");
      expect(res.data.actionReceipt).toMatchObject({ status: "completed" });
      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        candidateDriverIds?: string[];
      };
      expect(persisted.candidateDriverIds).toEqual([]);
    }
  });

  it("enforces mutual exclusion between dispatched accept claim and reject across peer view, controller reject, and SQL guard while preserving pre-dispatch reject, retry, and competing drivers (R16-B2)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const idB: BootstrapRequestIdentity = {
      ...driverIdentity(driverB),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    // Case 1: While writer's adapter.accept has executed (claim=dispatched, return pending), peer GET disables accept/reject and peer reject throws 403
    {
      const h = await setupR16MultiInstanceHarness("r16b2-dispatched-excl");
      let adapterExecutedResolve!: () => void;
      const adapterExecuted = new Promise<void>((r) => {
        adapterExecutedResolve = r;
      });
      let releaseReturn!: () => void;
      const returnGate = new Promise<void>((r) => {
        releaseReturn = r;
      });
      const acceptCalls: string[] = [];
      const origAccept = h.writer.sandboxAdapter.accept.bind(
        h.writer.sandboxAdapter,
      );
      vi.spyOn(h.writer.sandboxAdapter, "accept").mockImplementation(
        async (input) => {
          acceptCalls.push(input.driverId);
          const res = await origAccept(input);
          adapterExecutedResolve();
          await returnGate;
          return res;
        },
      );

      const writerAcceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r16b2-acc",
      );
      await adapterExecuted;

      const peerDetail = await h.peer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        "req-r16b2-peer-det",
      );
      expect(peerDetail.data.driverActionState).toBe("awaiting_platform");
      expect(peerDetail.data.allowedActions).toEqual([]);
      expect(
        peerDetail.data.availableActions?.filter((a) => a.enabled) ?? [],
      ).toEqual([]);

      const peerList = await h.peer.controller.listDriverTaskViews(
        idA,
        undefined,
        "req-r16b2-peer-list",
      );
      const listItem = peerList.data.items.find(
        (item) => item.taskId === h.ingested.mirrorOrderId,
      );
      expect(listItem?.driverActionState).toBe("awaiting_platform");
      expect(listItem?.allowedActions).toEqual([]);
      expect(
        listItem?.availableActions?.filter((a) => a.enabled) ?? [],
      ).toEqual([]);

      await expect(
        h.peer.controller.rejectForwardedOrder(
          h.ingested.mirrorOrderId,
          idA,
          { reason: "declined", expectedOfferEpoch: 1 } as never,
          "req-r16b2-peer-rej",
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });

      const persistedDuring = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        status?: string;
        candidateDriverIds?: string[];
        driverActionAudits?: Array<{ action?: string }>;
      };
      expect(persistedDuring.status).toBe("broadcasted");
      expect(persistedDuring.candidateDriverIds).toEqual([driverA]);
      expect(
        (persistedDuring.driverActionAudits ?? []).filter(
          (entry) => entry.action === "reject",
        ),
      ).toHaveLength(0);

      // Direct repository SQL guard also rejects dropping a dispatched driver or adding their reject audit on same-epoch broadcasted row
      const rowSnapshot = JSON.parse(
        JSON.stringify(h.storedOrders.get(h.ingested.mirrorOrderId)),
      ) as ForwardedOrderRecord;
      await expect(
        h.forwarderRepository.persistChanges({
          forwardedOrders: [
            {
              ...rowSnapshot,
              candidateDriverIds: [],
              driverActionAudits: [
                {
                  auditId: "aud-direct-r16b2",
                  requestId: "req-direct-r16b2",
                  actionName: "reject_forwarded_order",
                  driverId: driverA,
                  offerEpoch: 1,
                  action: "reject",
                },
              ],
              updatedAt: new Date(
                Date.parse(rowSnapshot.updatedAt) + 1000,
              ).toISOString(),
            },
          ],
        }),
      ).rejects.toThrow(/did not apply/);

      releaseReturn();
      const acceptRes = await writerAcceptPromise;
      expect(acceptRes.data.outcome).toBe("accept_pending");
      expect(acceptRes.data.actionReceipt).toMatchObject({
        status: "accepted",
      });
      expect(acceptCalls).toEqual([driverA]);
    }

    // Case 2: Pre-dispatch reject control (claim is "claimed", NOT "dispatched") -> reject succeeds and accept aborts with 0 dispatches
    {
      const h = await setupR16MultiInstanceHarness("r16b2-predispatch-rej");
      const { pauseAtPostClaim, releaseGate } = installPostClaimGate(
        h.forwarderRepository,
      );
      const acceptSpy = vi.spyOn(h.writer.sandboxAdapter, "accept");

      const writerAcceptPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r16b2-pre-acc",
      );
      await pauseAtPostClaim;

      const rejectRes = await h.peer.controller.rejectForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { reason: "declined", expectedOfferEpoch: 1 } as never,
        "req-r16b2-pre-rej",
      );
      expect(rejectRes.data.outcome).toBe("rejected");

      releaseGate();
      await expect(writerAcceptPromise).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      expect(acceptSpy).not.toHaveBeenCalled();
    }

    // Case 3: Multi-candidate competing driver control -> driverB retains enabled accept/reject and can reject while driverA is dispatched
    {
      const h = await setupR16MultiInstanceHarness(
        "r16b2-competing-driver",
        [driverA, driverB],
        "business_dispatch",
      );
      let adapterExecutedResolve!: () => void;
      const adapterExecuted = new Promise<void>((r) => {
        adapterExecutedResolve = r;
      });
      let releaseReturn!: () => void;
      const returnGate = new Promise<void>((r) => {
        releaseReturn = r;
      });
      const origAccept = h.writer.sandboxAdapter.accept.bind(
        h.writer.sandboxAdapter,
      );
      vi.spyOn(h.writer.sandboxAdapter, "accept").mockImplementation(
        async (input) => {
          const res = await origAccept(input);
          if (input.driverId === driverA) {
            adapterExecutedResolve();
            await returnGate;
          }
          return res;
        },
      );

      const acceptAPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r16b2-comp-accA",
      );
      await adapterExecuted;

      const detailB = await h.peer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idB,
        undefined,
        "req-r16b2-comp-detB",
      );
      expect(detailB.data.driverActionState).toBe("action_required");
      expect(detailB.data.allowedActions).toEqual(["accept", "reject"]);
      expect(
        detailB.data.availableActions?.find((a) => a.action === "accept")
          ?.enabled,
      ).toBe(true);
      expect(
        detailB.data.availableActions?.find((a) => a.action === "reject")
          ?.enabled,
      ).toBe(true);

      const rejectB = await h.peer.controller.rejectForwardedOrder(
        h.ingested.mirrorOrderId,
        idB,
        { reason: "declined", expectedOfferEpoch: 1 } as never,
        "req-r16b2-comp-rejB",
      );
      expect(rejectB.data.outcome).toBe("rejected");

      releaseReturn();
      const resA = await acceptAPromise;
      expect(resA.data.outcome).toBe("accept_pending");
      expect(resA.data.taskView?.localStatus).toBe("accept_pending");
    }
  });

  it("attributes competing business_dispatch accepts exclusively to explicit platform winner across ACK orderings and ID-less confirmation (R17-C1)", async () => {
    const driverA = "drv-demo-001";
    const driverB = "drv-demo-004";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const idB: BootstrapRequestIdentity = {
      ...driverIdentity(driverB),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const installDriverBlockedAdapter = (
      adapter: SandboxAdapter,
    ): {
      entered: Record<string, Promise<void>>;
      release: Record<string, () => void>;
    } => {
      const origAccept = adapter.accept.bind(adapter);
      const entered: Record<string, Promise<void>> = {};
      const release: Record<string, () => void> = {};
      const enteredResolve: Record<string, () => void> = {};
      for (const id of [driverA, driverB]) {
        entered[id] = new Promise<void>((r) => {
          enteredResolve[id] = r;
        });
      }
      vi.spyOn(adapter, "accept").mockImplementation(async (input) => {
        const res = await origAccept(input);
        enteredResolve[input.driverId]?.();
        await new Promise<void>((r) => {
          release[input.driverId] = r;
        });
        return res;
      });
      return { entered, release };
    };

    // Subcase 1: A ACKs first -> confirm B -> release B
    {
      const h = await setupR16MultiInstanceHarness(
        "r17c1-a-ack-confirm-b",
        [driverA, driverB],
        "business_dispatch",
      );
      const wGate = installDriverBlockedAdapter(h.writer.sandboxAdapter);
      const pGate = installDriverBlockedAdapter(h.peer.sandboxAdapter);

      const accA = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-1-accA",
      );
      await wGate.entered[driverA];
      const accB = h.peer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idB,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-1-accB",
      );
      await pGate.entered[driverB];

      wGate.release[driverA]!();
      await accA;

      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { acceptedDriverId: driverB },
        },
        "req-r17c1-1-sync",
      );

      pGate.release[driverB]!();
      const resB = await accB;
      expect(resB.data.outcome).toBe("confirmed_by_platform");
      expect(resB.data.actionReceipt?.status).toBe("completed");
      expect(resB.data.actionReceipt?.auditId).toBeTruthy();

      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        status?: string;
        acceptedDriverId?: string | null;
        authoritativeSnapshot?: { acceptedDriverId?: string };
        driverActionAudits?: Array<{ driverId?: string; action?: string }>;
      };
      expect(persisted.status).toBe("confirmed_by_platform");
      expect(persisted.acceptedDriverId).toBe(driverB);
      expect(persisted.authoritativeSnapshot?.acceptedDriverId).toBe(driverB);
      expect(persisted.driverActionAudits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ driverId: driverB, action: "accept" }),
        ]),
      );

      const detB = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idB,
        undefined,
        "req-r17c1-1-detB",
      );
      expect(detB.data.localStatus).toBe("confirmed_by_platform");
      expect(detB.data.driverActionState).toBe("in_progress");

      await expect(
        h.writer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-r17c1-1-detA",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }

    // Subcase 2: Reverse (B ACKs first -> confirm A -> release A)
    {
      const h = await setupR16MultiInstanceHarness(
        "r17c1-b-ack-confirm-a",
        [driverA, driverB],
        "business_dispatch",
      );
      const wGate = installDriverBlockedAdapter(h.writer.sandboxAdapter);
      const pGate = installDriverBlockedAdapter(h.peer.sandboxAdapter);

      const accA = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-2-accA",
      );
      await wGate.entered[driverA];
      const accB = h.peer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idB,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-2-accB",
      );
      await pGate.entered[driverB];

      pGate.release[driverB]!();
      await accB;

      await h.writer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { acceptedDriverId: driverA },
        },
        "req-r17c1-2-sync",
      );

      wGate.release[driverA]!();
      const resA = await accA;
      expect(resA.data.outcome).toBe("confirmed_by_platform");
      expect(resA.data.actionReceipt?.status).toBe("completed");
      expect(resA.data.actionReceipt?.auditId).toBeTruthy();

      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        acceptedDriverId?: string | null;
      };
      expect(persisted.acceptedDriverId).toBe(driverA);

      const detA = await h.peer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        "req-r17c1-2-detA",
      );
      expect(detA.data.localStatus).toBe("confirmed_by_platform");
      expect(detA.data.driverActionState).toBe("in_progress");

      await expect(
        h.peer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idB,
          undefined,
          "req-r17c1-2-detB",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }

    // Subcase 3: Both A and B ACK first -> confirm B
    {
      const h = await setupR16MultiInstanceHarness(
        "r17c1-both-ack-confirm-b",
        [driverA, driverB],
        "business_dispatch",
      );
      const wGate = installDriverBlockedAdapter(h.writer.sandboxAdapter);
      const pGate = installDriverBlockedAdapter(h.peer.sandboxAdapter);

      const accA = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-3-accA",
      );
      await wGate.entered[driverA];
      const accB = h.peer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idB,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-3-accB",
      );
      await pGate.entered[driverB];

      wGate.release[driverA]!();
      await accA;
      pGate.release[driverB]!();
      await expect(accB).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });

      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { acceptedDriverId: driverB },
        },
        "req-r17c1-3-sync",
      );

      const retryB = await h.peer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idB,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-3-accB-retry",
      );
      expect(retryB.data.outcome).toBe("confirmed_by_platform");
      expect(retryB.data.actionReceipt?.status).toBe("completed");
      expect(retryB.data.actionReceipt?.auditId).toBeTruthy();

      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        acceptedDriverId?: string | null;
        driverActionAudits?: Array<{ driverId?: string; action?: string }>;
      };
      expect(persisted.acceptedDriverId).toBe(driverB);
      expect(persisted.driverActionAudits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ driverId: driverB, action: "accept" }),
        ]),
      );

      const detB = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idB,
        undefined,
        "req-r17c1-3-detB",
      );
      expect(detB.data.driverActionState).toBe("in_progress");
      await expect(
        h.writer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-r17c1-3-detA",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }

    // Subcase 4: ID-less confirm first -> named confirm B second -> follow-up completed without ID preserves B
    {
      const h = await setupR16MultiInstanceHarness(
        "r17c1-idless-then-named-b",
        [driverA, driverB],
        "business_dispatch",
      );
      const wGate = installDriverBlockedAdapter(h.writer.sandboxAdapter);
      const pGate = installDriverBlockedAdapter(h.peer.sandboxAdapter);

      const accA = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-4-accA",
      );
      await wGate.entered[driverA];
      const accB = h.peer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idB,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-4-accB",
      );
      await pGate.entered[driverB];

      wGate.release[driverA]!();
      await accA;

      // ID-less confirm with 2 dispatched claims must NOT prematurely award A
      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "confirmed_by_platform" },
        "req-r17c1-4-sync-idless",
      );
      const afterIdless = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        acceptedDriverId?: string | null;
      };
      expect(afterIdless.acceptedDriverId).toBeNull();
      await expect(
        h.writer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-r17c1-4-detA-mid",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      await expect(
        h.peer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idB,
          undefined,
          "req-r17c1-4-detB-mid",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });

      // Follow-up named confirm B must find B's preserved dispatched claim and award B
      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { acceptedDriverId: driverB },
        },
        "req-r17c1-4-sync-b",
      );
      pGate.release[driverB]!();
      const resB = await accB;
      expect(resB.data.outcome).toBe("confirmed_by_platform");
      expect(resB.data.actionReceipt?.status).toBe("completed");
      expect(resB.data.actionReceipt?.auditId).toBeTruthy();

      const detB = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idB,
        undefined,
        "req-r17c1-4-detB-final",
      );
      expect(detB.data.localStatus).toBe("confirmed_by_platform");
      expect(detB.data.driverActionState).toBe("in_progress");
      await expect(
        h.writer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-r17c1-4-detA-final",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });

      // Positive control: follow-up completed sync without acceptedDriverId preserves B
      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "completed" },
        "req-r17c1-4-sync-done",
      );
      const detBDone = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idB,
        undefined,
        "req-r17c1-4-detB-done",
      );
      expect(detBDone.data.localStatus).toBe("completed_synced");
    }

    // Subcase 4b: Both A & B waiting -> ID-less confirm -> both 404 -> named confirm B -> B wins & A 404
    {
      const h = await setupR16MultiInstanceHarness(
        "r17c1-both-waiting-idless-then-b",
        [driverA, driverB],
        "business_dispatch",
      );
      const wGate = installDriverBlockedAdapter(h.writer.sandboxAdapter);
      const pGate = installDriverBlockedAdapter(h.peer.sandboxAdapter);

      const accA = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-4b-accA",
      );
      await wGate.entered[driverA];
      const accB = h.peer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idB,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c1-4b-accB",
      );
      await pGate.entered[driverB];

      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "confirmed_by_platform" },
        "req-r17c1-4b-sync-idless",
      );
      await expect(
        h.writer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-r17c1-4b-detA-mid",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      await expect(
        h.peer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idB,
          undefined,
          "req-r17c1-4b-detB-mid",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });

      await h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        {
          nativeStatus: "confirmed_by_platform",
          payload: { acceptedDriverId: driverB },
        },
        "req-r17c1-4b-sync-b",
      );
      wGate.release[driverA]!();
      pGate.release[driverB]!();
      await expect(accA).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
      const resB = await accB;
      expect(resB.data.outcome).toBe("confirmed_by_platform");
      expect(resB.data.actionReceipt?.status).toBe("completed");
      expect(resB.data.actionReceipt?.auditId).toBeTruthy();

      const detB = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idB,
        undefined,
        "req-r17c1-4b-detB-final",
      );
      expect(detB.data.localStatus).toBe("confirmed_by_platform");
      expect(detB.data.driverActionState).toBe("in_progress");
      await expect(
        h.writer.controller.getDriverTaskView(
          h.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-r17c1-4b-detA-final",
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: "DRIVER_TASK_VIEW_NOT_FOUND",
      });
    }
  });

  it("preserves dispatched accept claim across reportSyncFailure and stale cold-peer read before sync/reconciliation confirmation (R17-C2)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const installBlockedAccept = (adapter: SandboxAdapter) => {
      const origAccept = adapter.accept.bind(adapter);
      let enteredResolve!: () => void;
      const entered = new Promise<void>((r) => {
        enteredResolve = r;
      });
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      vi.spyOn(adapter, "accept").mockImplementation(async (input) => {
        const res = await origAccept(input);
        enteredResolve();
        await gate;
        return res;
      });
      return { entered, release };
    };

    // Subcase 1 & 2: reportSyncFailure(ACK_TIMEOUT) -> visible sync_failed/blocked -> syncNativeStatus or completeReconciliation confirms A
    for (const resolver of [
      "syncNativeStatus",
      "completeReconciliation",
    ] as const) {
      const h = await setupR16MultiInstanceHarness(`r17c2-fail-${resolver}`);
      const gate = installBlockedAccept(h.writer.sandboxAdapter);

      const accPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        `req-r17c2-${resolver}-acc`,
      );
      await gate.entered;

      await h.peer.forwarderService.reportSyncFailure(
        h.ingested.mirrorOrderId,
        {
          errorCode: "ACK_TIMEOUT",
          errorMessage: "ack timeout",
          retryable: true,
        },
        `req-r17c2-${resolver}-fail`,
      );

      // While sync_failed, A still sees the failed task with guidance
      const detDuringFail = await h.writer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        `req-r17c2-${resolver}-det-fail`,
      );
      expect(detDuringFail.data.localStatus).toBe("sync_failed");
      expect(detDuringFail.data.driverActionState).toBe("blocked");
      expect(detDuringFail.data.opsInstructions?.length).toBeGreaterThan(0);

      if (resolver === "syncNativeStatus") {
        await h.peer.controller.syncNativeStatus(
          h.ingested.mirrorOrderId,
          {
            nativeStatus: "confirmed_by_platform",
            payload: { acceptedDriverId: driverA },
          },
          `req-r17c2-${resolver}-resolve`,
        );
      } else {
        await h.peer.forwarderService.completeReconciliation(
          h.ingested.mirrorOrderId,
          {
            nativeStatus: "confirmed_by_platform",
            mismatchCount: 0,
            payload: { acceptedDriverId: driverA },
          },
          `req-r17c2-${resolver}-resolve`,
        );
      }

      gate.release();
      const accRes = await accPromise;
      expect(accRes.data.outcome).toBe("confirmed_by_platform");
      expect(accRes.data.actionReceipt?.status).toBe("completed");
      expect(accRes.data.actionReceipt?.auditId).toBeTruthy();

      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        status?: string;
        acceptedDriverId?: string | null;
      };
      expect(persisted.status).toBe("confirmed_by_platform");
      expect(persisted.acceptedDriverId).toBe(driverA);

      const detAfter = await h.peer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        `req-r17c2-${resolver}-det-after`,
      );
      expect(detAfter.data.localStatus).toBe("confirmed_by_platform");
      expect(detAfter.data.driverActionState).toBe("in_progress");
    }

    // Subcase 3: Cold peer's findOrderByMirrorId returns pre-dispatch snapshot, paused while writer dispatches A -> peer syncNativeStatus retries against fresh DB and attributes A
    {
      const h = await setupR16MultiInstanceHarness("r17c2-cold-stale-read");
      const gate = installBlockedAccept(h.writer.sandboxAdapter);

      const origFindByMirrorId = h.forwarderRepository.findOrderByMirrorId.bind(
        h.forwarderRepository,
      );
      let readCapturedResolve!: () => void;
      const readCaptured = new Promise<void>((r) => {
        readCapturedResolve = r;
      });
      let releaseStaleRead!: () => void;
      const staleReadGate = new Promise<void>((r) => {
        releaseStaleRead = r;
      });
      let firstCall = true;
      vi.spyOn(h.forwarderRepository, "findOrderByMirrorId").mockImplementation(
        async (...args) => {
          const result = await origFindByMirrorId(...args);
          if (firstCall) {
            firstCall = false;
            readCapturedResolve();
            await staleReadGate;
          }
          return result;
        },
      );

      const syncPromise = h.peer.controller.syncNativeStatus(
        h.ingested.mirrorOrderId,
        { nativeStatus: "confirmed_by_platform" },
        "req-r17c2-stale-sync",
      );
      await readCaptured;

      const accPromise = h.writer.controller.acceptForwardedOrder(
        h.ingested.mirrorOrderId,
        idA,
        { expectedOfferEpoch: 1 } as never,
        "req-r17c2-stale-acc",
      );
      await gate.entered;

      releaseStaleRead();
      const syncRes = await syncPromise;
      expect(syncRes.data.status).toBe("confirmed_by_platform");

      gate.release();
      const accRes = await accPromise;
      expect(accRes.data.outcome).toBe("confirmed_by_platform");
      expect(accRes.data.actionReceipt?.status).toBe("completed");
      expect(accRes.data.actionReceipt?.auditId).toBeTruthy();

      const persisted = h.storedOrders.get(h.ingested.mirrorOrderId) as {
        acceptedDriverId?: string | null;
      };
      expect(persisted.acceptedDriverId).toBe(driverA);

      const detAfter = await h.peer.controller.getDriverTaskView(
        h.ingested.mirrorOrderId,
        idA,
        undefined,
        "req-r17c2-stale-det",
      );
      expect(detAfter.data.localStatus).toBe("confirmed_by_platform");
      expect(detAfter.data.driverActionState).toBe("in_progress");
    }
  });

  it("enforces final presence/leave consistency in no-DATABASE_URL mode across broadcastOrder, acceptForwardedOrder, and rejectForwardedOrder (R17-DBC-1)", async () => {
    const savedDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const driverA = "drv-demo-001";
      const driverB = "drv-demo-004";
      const idA: BootstrapRequestIdentity = {
        ...driverIdentity(driverA),
        scopes: ["dispatch:read", "driver:read", "driver:write"],
      };
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();

      const setupNoDbRuntime = async (
        driversToBind: string[],
        serviceBucket:
          | "standard_taxi"
          | "business_dispatch" = "business_dispatch",
      ) => {
        const db = new DatabaseService();
        expect(db.isEnabled()).toBe(false);
        const auditNotificationService = new AuditNotificationService();
        const forwarderRepository = new ForwarderRepository(db);
        const registryRepository = new RegulatoryRegistryRepository(db);
        const presenceRepository = new PlatformPresenceRepository(db);
        const leaveRepository = new DriverLeaveRepository(db);
        const driverLeaveService = new DriverLeaveService(leaveRepository);
        const regulatoryRegistryService = new RegulatoryRegistryService(
          undefined,
          auditNotificationService,
          new DriverProfileService(auditNotificationService),
          registryRepository,
        );
        const vehicleEligibilityService = new VehicleEligibilityService(
          regulatoryRegistryService,
          auditNotificationService,
        );
        const sandboxAdapter = new SandboxAdapter();
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
          undefined,
          serviceBucket === "business_dispatch"
            ? undefined
            : vehicleEligibilityService,
        );
        await forwarderService.onModuleInit();
        const presenceService = new PlatformPresenceService(
          presenceRepository,
          forwarderService,
          driverLeaveService,
          sandboxAdapter,
        );
        const presenceController = new PlatformPresenceController(
          presenceService,
          auditNotificationService,
        );
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
          presenceService,
        );

        const boundByDriver = new Map<
          string,
          Awaited<ReturnType<PlatformPresenceController["bindAccount"]>>
        >();
        for (const targetDriverId of driversToBind) {
          const targetId: BootstrapRequestIdentity = {
            ...driverIdentity(targetDriverId),
            scopes: ["dispatch:read", "driver:read", "driver:write"],
          };
          const bound = await presenceController.bindAccount(
            targetId,
            { platformCode: "forwarder_sandbox" },
            undefined,
            `req-dbc-bind-${targetDriverId}`,
          );
          await presenceController.setOnline(
            targetId,
            {
              platformCode: "forwarder_sandbox",
              tokenExpiresAt: validExpiry,
              expectedAccountId: bound.data.accountId,
              expectedBindingEpoch: bound.data.bindingEpoch,
            },
            undefined,
            `req-dbc-on-${targetDriverId}`,
          );
          boundByDriver.set(targetDriverId, bound);
        }

        return {
          leaveRepository,
          sandboxAdapter,
          forwarderService,
          presenceService,
          presenceController,
          controller,
          boundByDriver,
        };
      };

      const installOfflineAtLeaveRead = (
        rt: Awaited<ReturnType<typeof setupNoDbRuntime>>,
        triggerAtCount: number,
        targetIdentity: BootstrapRequestIdentity,
        targetDriverId: string,
      ) => {
        const origFindByDriver = rt.leaveRepository.findByDriver.bind(
          rt.leaveRepository,
        );
        let count = 0;
        let triggered = false;
        let switching = false;
        const bound = rt.boundByDriver.get(targetDriverId)!;
        return vi
          .spyOn(rt.leaveRepository, "findByDriver")
          .mockImplementation(async (driverId) => {
            if (!switching) {
              count += 1;
              if (!triggered && count === triggerAtCount) {
                triggered = true;
                switching = true;
                try {
                  await rt.presenceController.setOffline(
                    targetIdentity,
                    {
                      platformCode: "forwarder_sandbox",
                      expectedAccountId: bound.data.accountId,
                      expectedBindingEpoch: bound.data.bindingEpoch,
                    },
                    undefined,
                    `req-dbc-off-${targetDriverId}-${triggerAtCount}`,
                  );
                } finally {
                  switching = false;
                }
              }
            }
            return origFindByDriver(driverId);
          });
      };

      // Case 1a: 2nd broadcastOrder([A]) -> setOffline(A) during 1st findByDriver -> 400 & offerEpoch stays 1
      {
        const rt = await setupNoDbRuntime([driverA]);
        const ingested = await rt.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: "r17dbc1-single-bcast",
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          "req-dbc1a-ing",
        );
        await rt.forwarderService.broadcastOrder(
          ingested.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          "req-dbc1a-bcast1",
        );
        installOfflineAtLeaveRead(rt, 1, idA, driverA);

        await expect(
          rt.forwarderService.broadcastOrder(
            ingested.mirrorOrderId,
            { candidateDriverIds: [driverA] },
            "req-dbc1a-bcast2",
          ),
        ).rejects.toMatchObject({
          status: 400,
          code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
        });
        expect(
          rt.forwarderService.getOrderOfferEpoch(ingested.mirrorOrderId),
        ).toBe(1);
      }

      // Case 1b: 2nd broadcastOrder([A, B]) -> setOffline(A) while reading leave for B -> epoch 2 keeps only [B]
      {
        const rt = await setupNoDbRuntime([driverA, driverB]);
        const ingested = await rt.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: "r17dbc1-mixed-bcast",
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          "req-dbc1b-ing",
        );
        await rt.forwarderService.broadcastOrder(
          ingested.mirrorOrderId,
          { candidateDriverIds: [driverA, driverB] },
          "req-dbc1b-bcast1",
        );
        installOfflineAtLeaveRead(rt, 2, idA, driverA);

        const res = await rt.forwarderService.broadcastOrder(
          ingested.mirrorOrderId,
          { candidateDriverIds: [driverA, driverB] },
          "req-dbc1b-bcast2",
        );
        expect(res.candidateDriverIds).toEqual([driverB]);
        expect(
          rt.forwarderService.getOrderOfferEpoch(ingested.mirrorOrderId),
        ).toBe(2);
      }

      // Case 1c: acceptForwardedOrder from controller -> setOffline(A) on 3rd findByDriver -> 403 & 0 adapter calls
      {
        const rt = await setupNoDbRuntime([driverA]);
        const acceptSpy = vi.spyOn(rt.sandboxAdapter, "accept");
        const ingested = await rt.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: "r17dbc1-accept-race",
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          "req-dbc1c-ing",
        );
        await rt.forwarderService.broadcastOrder(
          ingested.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          "req-dbc1c-bcast",
        );
        installOfflineAtLeaveRead(rt, 3, idA, driverA);

        await expect(
          rt.controller.acceptForwardedOrder(
            ingested.mirrorOrderId,
            idA,
            { expectedOfferEpoch: 1 } as never,
            "req-dbc1c-acc",
          ),
        ).rejects.toMatchObject({
          status: 403,
          code: "ACTION_NOT_AUTHORIZED",
        });
        expect(acceptSpy).not.toHaveBeenCalled();
      }

      // Case 1d: rejectForwardedOrder from controller -> setOffline(A) on 2nd and 3rd findByDriver (and 4th when sync snapshot unavailable) -> 403 & candidate kept
      for (const triggerRead of [2, 3, 4] as const) {
        const rt = await setupNoDbRuntime([driverA]);
        if (triggerRead === 4) {
          vi.spyOn(rt.leaveRepository, "isDriverOnLeaveSync").mockReturnValue(
            undefined,
          );
        }
        const ingested = await rt.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: `r17dbc1-reject-race-${triggerRead}`,
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          `req-dbc1d-ing-${triggerRead}`,
        );
        await rt.forwarderService.broadcastOrder(
          ingested.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          `req-dbc1d-bcast-${triggerRead}`,
        );
        installOfflineAtLeaveRead(rt, triggerRead, idA, driverA);

        await expect(
          rt.controller.rejectForwardedOrder(
            ingested.mirrorOrderId,
            idA,
            { reason: "declined", expectedOfferEpoch: 1 } as never,
            `req-dbc1d-rej-${triggerRead}`,
          ),
        ).rejects.toMatchObject({
          status: 403,
          code: "ACTION_NOT_AUTHORIZED",
        });
        const order = rt.forwarderService.getOrder(ingested.mirrorOrderId);
        expect(order.candidateDriverIds).toEqual([driverA]);
        expect(
          rt.forwarderService.getDriverActionAudit(
            ingested.mirrorOrderId,
            driverA,
            "reject",
            1,
          ),
        ).toBeNull();
      }

      // Control: online driver succeeds for broadcast, accept, and reject
      {
        const rt = await setupNoDbRuntime([driverA]);
        const orderOk = await rt.forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: "r17dbc1-ctrl-ok",
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "business_dispatch",
            },
          },
          "req-dbc1-ctrl-ing",
        );
        await rt.forwarderService.broadcastOrder(
          orderOk.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          "req-dbc1-ctrl-bcast",
        );
        const accOk = await rt.controller.acceptForwardedOrder(
          orderOk.mirrorOrderId,
          idA,
          { expectedOfferEpoch: 1 } as never,
          "req-dbc1-ctrl-acc",
        );
        expect(accOk.data.outcome).toBe("accept_pending");
      }
    } finally {
      if (savedDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = savedDatabaseUrl;
      }
    }
  });

  it("tracks dispatched accept claim in no-DATABASE_URL standard_taxi mode to block concurrent reject and attribute confirmation (R17-DBC-2)", async () => {
    const savedDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const driverA = "drv-demo-001";
      const idA: BootstrapRequestIdentity = {
        ...driverIdentity(driverA),
        scopes: ["dispatch:read", "driver:read", "driver:write"],
      };
      const validExpiry = new Date(
        Date.now() + 96 * 60 * 60 * 1000,
      ).toISOString();

      const setupNoDbTaxi = async (extId: string) => {
        const db = new DatabaseService();
        expect(db.isEnabled()).toBe(false);
        const auditNotificationService = new AuditNotificationService();
        const forwarderRepository = new ForwarderRepository(db);
        const registryRepository = new RegulatoryRegistryRepository(db);
        const presenceRepository = new PlatformPresenceRepository(db);
        const leaveRepository = new DriverLeaveRepository(db);
        const driverLeaveService = new DriverLeaveService(leaveRepository);
        const regulatoryRegistryService = new RegulatoryRegistryService(
          undefined,
          auditNotificationService,
          new DriverProfileService(auditNotificationService),
          registryRepository,
        );
        const vehicleEligibilityService = new VehicleEligibilityService(
          regulatoryRegistryService,
          auditNotificationService,
        );
        const sandboxAdapter = new SandboxAdapter();
        const forwarderService = new ForwarderService(
          regulatoryRegistryService,
          auditNotificationService,
          [sandboxAdapter],
          forwarderRepository,
          undefined,
          vehicleEligibilityService,
        );
        await forwarderService.onModuleInit();
        const presenceService = new PlatformPresenceService(
          presenceRepository,
          forwarderService,
          driverLeaveService,
          sandboxAdapter,
        );
        const presenceController = new PlatformPresenceController(
          presenceService,
          auditNotificationService,
        );
        const controller = new ForwarderController(
          forwarderService,
          auditNotificationService,
          regulatoryRegistryService,
          presenceService,
        );
        const bound = await presenceController.bindAccount(
          idA,
          { platformCode: "forwarder_sandbox" },
          undefined,
          `req-dbc2-bind-${extId}`,
        );
        await presenceController.setOnline(
          idA,
          {
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: validExpiry,
            expectedAccountId: bound.data.accountId,
            expectedBindingEpoch: bound.data.bindingEpoch,
          },
          undefined,
          `req-dbc2-on-${extId}`,
        );
        const ingested = await forwarderService.ingestExternalOrder(
          {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
            externalOrderId: extId,
            payload: {
              ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
              serviceBucket: "standard_taxi",
            },
          },
          `req-dbc2-ing-${extId}`,
        );
        await forwarderService.broadcastOrder(
          ingested.mirrorOrderId,
          { candidateDriverIds: [driverA] },
          `req-dbc2-bcast-${extId}`,
        );
        return {
          sandboxAdapter,
          forwarderService,
          controller,
          ingested,
        };
      };

      // Case 2a & 2b: While adapter.accept is blocked -> GET awaiting_platform, reject 403, confirm attributes A + audit + receipt
      {
        const rt = await setupNoDbTaxi("r17dbc2-dispatched-sync");
        const origAccept = rt.sandboxAdapter.accept.bind(rt.sandboxAdapter);
        let enteredResolve!: () => void;
        const entered = new Promise<void>((r) => {
          enteredResolve = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const acceptSpy = vi
          .spyOn(rt.sandboxAdapter, "accept")
          .mockImplementation(async (input) => {
            const res = await origAccept(input);
            enteredResolve();
            await gate;
            return res;
          });

        const accPromise = rt.controller.acceptForwardedOrder(
          rt.ingested.mirrorOrderId,
          idA,
          { expectedOfferEpoch: 1 } as never,
          "req-dbc2-acc",
        );
        await entered;

        const detWhile = await rt.controller.getDriverTaskView(
          rt.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-dbc2-det-while",
        );
        expect(detWhile.data.driverActionState).toBe("awaiting_platform");
        expect(detWhile.data.allowedActions).toEqual([]);
        expect(
          detWhile.data.availableActions?.find((a) => a.action === "reject")
            ?.enabled ?? false,
        ).toBe(false);

        await expect(
          rt.controller.rejectForwardedOrder(
            rt.ingested.mirrorOrderId,
            idA,
            { reason: "declined", expectedOfferEpoch: 1 } as never,
            "req-dbc2-rej-while",
          ),
        ).rejects.toMatchObject({
          status: 403,
          code: "ACTION_NOT_AUTHORIZED",
        });
        expect(
          rt.forwarderService.getOrder(rt.ingested.mirrorOrderId)
            .candidateDriverIds,
        ).toEqual([driverA]);
        expect(
          rt.forwarderService.getDriverActionAudit(
            rt.ingested.mirrorOrderId,
            driverA,
            "reject",
            1,
          ),
        ).toBeNull();

        await rt.controller.syncNativeStatus(
          rt.ingested.mirrorOrderId,
          { nativeStatus: "confirmed_by_platform" },
          "req-dbc2-sync-confirm",
        );

        release();
        const accRes = await accPromise;
        expect(acceptSpy).toHaveBeenCalledTimes(1);
        expect(accRes.data.outcome).toBe("confirmed_by_platform");
        expect(accRes.data.actionReceipt?.status).toBe("completed");
        expect(accRes.data.actionReceipt?.auditId).toBeTruthy();

        const detAfter = await rt.controller.getDriverTaskView(
          rt.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-dbc2-det-after",
        );
        expect(detAfter.data.localStatus).toBe("confirmed_by_platform");
        expect(detAfter.data.driverActionState).toBe("in_progress");
      }

      // Control 1: Pre-dispatch reject succeeds
      {
        const rt = await setupNoDbTaxi("r17dbc2-predispatch-rej");
        const rejRes = await rt.controller.rejectForwardedOrder(
          rt.ingested.mirrorOrderId,
          idA,
          { reason: "declined", expectedOfferEpoch: 1 } as never,
          "req-dbc2-ctrl-rej",
        );
        expect(rejRes.data.outcome).toBe("rejected");
        expect(rejRes.data.actionReceipt?.status).toBe("completed");
      }

      // Control 2: Cancelled while adapter return blocked -> read_only
      {
        const rt = await setupNoDbTaxi("r17dbc2-cancel-while");
        const origAccept = rt.sandboxAdapter.accept.bind(rt.sandboxAdapter);
        let enteredResolve!: () => void;
        const entered = new Promise<void>((r) => {
          enteredResolve = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        vi.spyOn(rt.sandboxAdapter, "accept").mockImplementation(
          async (input) => {
            const res = await origAccept(input);
            enteredResolve();
            await gate;
            return res;
          },
        );
        const accPromise = rt.controller.acceptForwardedOrder(
          rt.ingested.mirrorOrderId,
          idA,
          { expectedOfferEpoch: 1 } as never,
          "req-dbc2-ctrl-cancel-acc",
        );
        await entered;
        await rt.controller.syncNativeStatus(
          rt.ingested.mirrorOrderId,
          { nativeStatus: "cancelled_by_platform" },
          "req-dbc2-ctrl-cancel-sync",
        );
        release();
        await expect(accPromise).rejects.toMatchObject({
          status: 404,
          code: "DRIVER_TASK_VIEW_NOT_FOUND",
        });
        const detCancel = await rt.controller.getDriverTaskView(
          rt.ingested.mirrorOrderId,
          idA,
          undefined,
          "req-dbc2-ctrl-cancel-det",
        );
        expect(detCancel.data.localStatus).toBe("cancelled_by_platform");
        expect(detCancel.data.driverActionState).toBe("read_only");
      }
    } finally {
      if (savedDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = savedDatabaseUrl;
      }
    }
  });

  it("re-evaluates token expiry, leave startTime, and suppression effectiveStart against current time after lock:order wait in PG TX (R17-T)", async () => {
    const driverA = "drv-demo-001";
    const idA: BootstrapRequestIdentity = {
      ...driverIdentity(driverA),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };

    const runR17TScenario = async (options: {
      action: "accept" | "reject" | "broadcast";
      tokenOffsetFrom72hMs: number;
      leaveOffsetMs?: number | null;
      suppressionOffsetMs?: number | null;
      advanceOnLockOrderMs: number;
      externalOrderId: string;
    }) => {
      const baseNow = new Date("2026-12-15T12:00:00.000Z").getTime();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(baseNow);

      const storedOrders = new Map<string, Record<string, unknown>>();
      const storedPresence = new Map<string, Record<string, unknown>>();
      const storedLeaves: Array<Record<string, unknown>> = [];
      const storedSuppressions: Array<{
        source_incident_id: string;
        driver_id: string;
        active: boolean;
        reason_code: string;
        expires_at: string;
        lifted_at: string | null;
        updated_at: string;
        record: Record<string, unknown>;
      }> = [];
      const txLog: string[] = [];
      let inTxDepth = 0;
      let inTxWaitingObserved = 0;
      let poolRef: Pool | null = null;
      let lockOrderAdvanced = false;

      const executeSql = (sql: string, params?: unknown[]) => {
        if (poolRef && inTxDepth > 0) {
          inTxWaitingObserved = Math.max(
            inTxWaitingObserved,
            poolRef.waitingCount,
          );
        }
        const trimmed = sql.trim();
        if (
          /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT)/i.test(
            trimmed,
          )
        ) {
          const verb = trimmed.split(/\s+/)[0]!.toUpperCase();
          if (verb === "BEGIN") {
            inTxDepth += 1;
          } else if (verb === "COMMIT" || verb === "ROLLBACK") {
            inTxDepth = Math.max(0, inTxDepth - 1);
          }
          txLog.push(`tx:${verb}`);
          return { rows: [], rowCount: 0, command: verb };
        }
        if (
          sql.includes("reg.phase1_registry_drivers") &&
          sql.includes("FOR UPDATE")
        ) {
          txLog.push("lock:driver");
          return { rows: [{ driver_id: driverA }], rowCount: 1 };
        }
        if (sql.includes("ops.phase1_driver_matching_suppressions")) {
          if (sql.includes("EXISTS (")) {
            const nowMs = Date.now();
            const held = storedSuppressions.some((row) => {
              if (
                row.driver_id !== String(params?.[0]) ||
                !row.active ||
                row.lifted_at
              ) {
                return false;
              }
              if (row.reason_code === "DRIVER_ON_LEAVE") return false;
              const exp = Date.parse(row.expires_at);
              const startRaw =
                typeof row.record.effectiveStart === "string"
                  ? Date.parse(row.record.effectiveStart)
                  : Number.NaN;
              return (
                exp > nowMs && (!Number.isFinite(startRaw) || startRaw <= nowMs)
              );
            });
            return { rows: [{ held }], rowCount: 1 };
          }
          const targetDriver = params?.[0] ? String(params[0]) : null;
          const rows = targetDriver
            ? storedSuppressions.filter((s) => s.driver_id === targetDriver)
            : storedSuppressions;
          return { rows, rowCount: rows.length };
        }
        if (sql.includes("ops.phase1_driver_leave_requests")) {
          txLog.push("read:leave");
          return {
            rows: storedLeaves.map((leave) => ({ record: leave })),
            rowCount: storedLeaves.length,
          };
        }
        if (sql.includes("ops.phase1_platform_presence")) {
          if (sql.includes("INSERT INTO ops.phase1_platform_presence")) {
            const pDriverId = String(params?.[0]);
            const pPlatformCode = String(params?.[1]);
            const rawJson = params?.[10];
            const parsedRecord =
              typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
            const row = {
              driver_id: pDriverId,
              platform_code: pPlatformCode,
              account_id: params?.[2] ?? null,
              online_status: String(params?.[3] ?? "offline"),
              eligibility: String(params?.[4] ?? "pending"),
              token_expires_at: params?.[5] ?? null,
              reauth_required: Boolean(params?.[6]),
              last_online_at: params?.[7] ?? null,
              last_offline_at: params?.[8] ?? null,
              last_heartbeat_at: params?.[9] ?? null,
              updated_at: new Date().toISOString(),
              record: parsedRecord,
            };
            storedPresence.set(`${pDriverId}:${pPlatformCode}`, row);
            return { rows: [row], rowCount: 1 };
          }
          if (sql.includes("UPDATE ops.phase1_platform_presence")) {
            const pDriverId = String(params?.[0]);
            const pPlatformCode = String(params?.[1]);
            const existing = storedPresence.get(
              `${pDriverId}:${pPlatformCode}`,
            );
            if (!existing) return { rows: [], rowCount: 0 };
            const nextStatus = sql.includes("online_status = 'online'")
              ? "online"
              : sql.includes("online_status = 'offline'")
                ? "offline"
                : String(existing.online_status);
            const hasExplicitExpiry = params && params.length >= 9;
            const nextTokenExpiry = hasExplicitExpiry
              ? params[3]
              : existing.token_expires_at;
            const nextReauthRequired = hasExplicitExpiry
              ? Boolean(params[4])
              : Boolean(existing.reauth_required);
            const nextOnlineAt = hasExplicitExpiry
              ? params[5]
              : existing.last_online_at;
            const existingRec =
              typeof existing.record === "string"
                ? (JSON.parse(existing.record) as Record<string, unknown>)
                : { ...(existing.record as Record<string, unknown>) };
            const updatedRow = {
              ...existing,
              online_status: nextStatus,
              token_expires_at: nextTokenExpiry,
              reauth_required: nextReauthRequired,
              last_online_at: nextOnlineAt ?? existing.last_online_at,
              last_heartbeat_at: nextOnlineAt ?? existing.last_heartbeat_at,
              updated_at: new Date().toISOString(),
              record: {
                ...existingRec,
                status: nextStatus,
                reauthRequired: nextReauthRequired,
                tokenExpiresAt: nextTokenExpiry
                  ? nextTokenExpiry instanceof Date
                    ? nextTokenExpiry.toISOString()
                    : String(nextTokenExpiry)
                  : null,
              },
            };
            storedPresence.set(`${pDriverId}:${pPlatformCode}`, updatedRow);
            return { rows: [updatedRow], rowCount: 1 };
          }
          if (sql.includes("SELECT driver_id, platform_code")) {
            if (sql.includes("FOR UPDATE")) {
              txLog.push("lock:presence");
            }
            const pDriverId = String(params?.[0]);
            const rows = [...storedPresence.values()].filter(
              (row) => row.driver_id === pDriverId,
            );
            return { rows, rowCount: rows.length };
          }
        }
        if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
          const mirrorOrderId = String(params?.[0]);
          const incoming = JSON.parse(String(params?.[6])) as Record<
            string,
            unknown
          >;
          storedOrders.set(mirrorOrderId, incoming);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
          return { rows: [], rowCount: 1 };
        }
        if (
          sql.includes("ops.phase1_forwarded_orders") &&
          sql.includes("FOR UPDATE")
        ) {
          txLog.push("lock:order");
          if (!lockOrderAdvanced && options.advanceOnLockOrderMs > 0) {
            lockOrderAdvanced = true;
            vi.advanceTimersByTime(options.advanceOnLockOrderMs);
          }
        } else if (sql.includes("'state', 'dispatched'")) {
          txLog.push("cas:dispatched");
        }
        const handled = handleForwardedOrderClaimAndReadbackQuery(sql, params, {
          get: (id) => storedOrders.get(id),
          set: (id, rec) => storedOrders.set(id, rec),
          values: () => storedOrders.values(),
        });
        return handled ?? { rows: [], rowCount: 0 };
      };

      class MockPgClient extends EventEmitter {
        connect(cb?: (err?: Error | null) => void) {
          queueMicrotask(() => cb?.(null));
        }
        query(
          textOrConfig: string | { text: string; values?: unknown[] },
          valuesOrCb?: unknown[] | ((err: Error | null, res?: unknown) => void),
          maybeCb?: (err: Error | null, res?: unknown) => void,
        ) {
          const sql =
            typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
          const values = Array.isArray(valuesOrCb)
            ? valuesOrCb
            : typeof textOrConfig === "object"
              ? textOrConfig.values
              : undefined;
          const cb = typeof valuesOrCb === "function" ? valuesOrCb : maybeCb;
          const promise = new Promise((resolve) => {
            setImmediate(() => {
              resolve(executeSql(sql, values));
            });
          });
          if (cb) {
            promise.then(
              (res) => cb(null, res),
              (err) => cb(err as Error),
            );
            return undefined;
          }
          return promise;
        }
        end(cb?: (err?: Error | null) => void) {
          queueMicrotask(() => cb?.(null));
        }
      }

      const pool = new Pool({
        max: 1,
        connectionTimeoutMillis: 250,
        Client: MockPgClient as never,
      });
      poolRef = pool;
      const databaseService = new DatabaseService(pool);
      const forwarderRepository = new ForwarderRepository(databaseService);
      const presenceRepository = new PlatformPresenceRepository(
        databaseService,
      );
      const driverLeaveRepository = new DriverLeaveRepository(databaseService);
      const driverLeaveService = new DriverLeaveService(driverLeaveRepository);
      const auditNotificationService = new AuditNotificationService();
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        {
          isEnabled: () => true,
          loadDriverMatchingSuppressions: async (
            targetDriverId?: string,
            executor?: {
              query: (
                sql: string,
                params?: unknown[],
              ) => Promise<{ rows: unknown[] }>;
            },
          ) => {
            const runner = executor ?? databaseService;
            const res = (await runner.query(
              "SELECT source_incident_id, driver_id, active, reason_code, expires_at, lifted_at, updated_at, record FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
              [targetDriverId ?? driverA],
            )) as { rows: unknown[] };
            return res.rows;
          },
          lockDriverMatchingAuthority: async (
            targetDriverId: string,
            executor: {
              query: (
                sql: string,
                params?: unknown[],
              ) => Promise<{ rows: unknown[] }>;
            },
          ) => {
            await executor.query(
              "SELECT driver_id FROM reg.phase1_registry_drivers WHERE driver_id = $1 FOR UPDATE",
              [targetDriverId],
            );
            const res = (await executor.query(
              "SELECT source_incident_id, driver_id, active, reason_code, expires_at, lifted_at, updated_at, record FROM ops.phase1_driver_matching_suppressions WHERE driver_id = $1",
              [targetDriverId],
            )) as { rows: unknown[] };
            return res.rows;
          },
        } as never,
      );
      const sandboxAdapter = new SandboxAdapter();
      const acceptSpy = vi
        .spyOn(sandboxAdapter, "accept")
        .mockImplementation(async (input) => {
          txLog.push("adapter:accept");
          return SandboxAdapter.prototype.accept.call(sandboxAdapter, input);
        });

      const seededMirrorOrderId = `FWD-r17t-${options.externalOrderId}`;
      const nowIso = new Date(baseNow).toISOString();
      const initialStatus =
        options.action === "broadcast" ? "received" : "broadcasted";
      storedOrders.set(seededMirrorOrderId, {
        mirrorOrderId: seededMirrorOrderId,
        platformCode: "forwarder_sandbox",
        externalOrderId: options.externalOrderId,
        dispatchSemantics: "competitive_broadcast",
        status: initialStatus,
        ...(initialStatus === "broadcasted" ? { offerEpoch: 1 } : {}),
        candidateDriverIds: initialStatus === "broadcasted" ? [driverA] : [],
        acceptedDriverId: null,
        lastNativeStatus: null,
        payload: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
        authoritativeSnapshot: {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
          serviceBucket: "standard_taxi",
        },
        financeContext: {
          fareAuthority: "external_platform",
          settlementAuthority: "external_platform",
          driverPayoutAuthority: "external_platform",
          localLedgerMode: "shadow_only",
        },
        manualFallback: {
          required: false,
          reason: null,
          requestedAt: null,
          requestedBy: null,
          notes: null,
        },
        lastSyncError: null,
        reconciliationJob: null,
        acceptRelayClaim: null,
        acceptRelayClaims: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        presenceRepository,
        forwarderService,
        driverLeaveService,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );

      try {
        const tokenExpiry = new Date(
          baseNow + 72 * 60 * 60 * 1000 + options.tokenOffsetFrom72hMs,
        ).toISOString();
        const bound = await presenceController.bindAccount(
          idA,
          { platformCode: "forwarder_sandbox" },
          undefined,
          `req-r17t-bind-${options.externalOrderId}`,
        );
        await presenceController.setOnline(
          idA,
          {
            platformCode: "forwarder_sandbox",
            tokenExpiresAt: tokenExpiry,
            expectedAccountId: bound.data.accountId,
            expectedBindingEpoch: bound.data.bindingEpoch,
          },
          undefined,
          `req-r17t-on-${options.externalOrderId}`,
        );

        if (
          options.leaveOffsetMs !== undefined &&
          options.leaveOffsetMs !== null
        ) {
          storedLeaves.push({
            leaveId: `lv-r17t-${options.externalOrderId}`,
            driverId: driverA,
            status: "approved",
            startTime: new Date(baseNow + options.leaveOffsetMs).toISOString(),
            endTime: new Date(baseNow + 2 * 60 * 60 * 1000).toISOString(),
            createdAt: nowIso,
          });
        }
        if (
          options.suppressionOffsetMs !== undefined &&
          options.suppressionOffsetMs !== null
        ) {
          storedSuppressions.push({
            source_incident_id: `inc-r17t-${options.externalOrderId}`,
            driver_id: driverA,
            active: true,
            reason_code: "incident_hold",
            expires_at: new Date(baseNow + 2 * 60 * 60 * 1000).toISOString(),
            lifted_at: null,
            updated_at: nowIso,
            record: {
              sourceIncidentId: `inc-r17t-${options.externalOrderId}`,
              driverId: driverA,
              active: true,
              reasonCode: "incident_hold",
              effectiveStart: new Date(
                baseNow + options.suppressionOffsetMs,
              ).toISOString(),
              expiresAt: new Date(baseNow + 2 * 60 * 60 * 1000).toISOString(),
            },
          });
        }

        txLog.length = 0;
        inTxDepth = 0;
        inTxWaitingObserved = 0;
        lockOrderAdvanced = false;

        let outcome: unknown;
        let caught: unknown = null;
        try {
          if (options.action === "accept") {
            outcome = await controller.acceptForwardedOrder(
              seededMirrorOrderId,
              idA,
              { expectedOfferEpoch: 1 } as never,
              `req-r17t-acc-${options.externalOrderId}`,
            );
          } else if (options.action === "reject") {
            outcome = await controller.rejectForwardedOrder(
              seededMirrorOrderId,
              idA,
              { reason: "declined", expectedOfferEpoch: 1 } as never,
              `req-r17t-rej-${options.externalOrderId}`,
            );
          } else {
            outcome = await forwarderService.broadcastOrder(
              seededMirrorOrderId,
              { candidateDriverIds: [driverA] },
              `req-r17t-bcast-${options.externalOrderId}`,
            );
          }
        } catch (err) {
          caught = err;
        }
        return {
          outcome,
          caught,
          acceptCalls: acceptSpy.mock.calls.length,
          txLog: [...txLog],
          inTxWaitingObserved,
          storedOrder: storedOrders.get(seededMirrorOrderId),
        };
      } finally {
        vi.useRealTimers();
        await databaseService.onModuleDestroy();
      }
    };

    // 1. Token 72h boundary crossed during lock:order (+1100ms over +1000ms) -> 0 dispatches, 403/400
    {
      const acc = await runR17TScenario({
        action: "accept",
        tokenOffsetFrom72hMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-tok-acc",
      });
      expect(acc.caught).toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(acc.acceptCalls).toBe(0);
      expect(acc.txLog).not.toContain("cas:dispatched");
      expect(acc.inTxWaitingObserved).toBe(0);

      const rej = await runR17TScenario({
        action: "reject",
        tokenOffsetFrom72hMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-tok-rej",
      });
      expect(rej.caught).toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(rej.storedOrder?.status).toBe("broadcasted");
      expect(rej.storedOrder?.candidateDriverIds).toEqual([driverA]);

      const bcast = await runR17TScenario({
        action: "broadcast",
        tokenOffsetFrom72hMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-tok-bcast",
      });
      expect(bcast.caught).toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      expect(bcast.storedOrder?.status).toBe("received");
    }

    // 2. Approved leave startTime boundary crossed during lock:order (+1100ms over +1000ms)
    {
      const acc = await runR17TScenario({
        action: "accept",
        tokenOffsetFrom72hMs: 24 * 60 * 60 * 1000,
        leaveOffsetMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-lv-acc",
      });
      expect(acc.caught).toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });
      expect(acc.acceptCalls).toBe(0);
      expect(acc.txLog).not.toContain("cas:dispatched");

      const rej = await runR17TScenario({
        action: "reject",
        tokenOffsetFrom72hMs: 24 * 60 * 60 * 1000,
        leaveOffsetMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-lv-rej",
      });
      expect(rej.caught).toMatchObject({
        status: 403,
        code: "ACTION_NOT_AUTHORIZED",
      });

      const bcast = await runR17TScenario({
        action: "broadcast",
        tokenOffsetFrom72hMs: 24 * 60 * 60 * 1000,
        leaveOffsetMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-lv-bcast",
      });
      expect(bcast.caught).toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      expect(bcast.storedOrder?.status).toBe("received");
    }

    // 3. Scheduled matching suppression effectiveStart crossed during lock:order (+1100ms over +1000ms)
    {
      const acc = await runR17TScenario({
        action: "accept",
        tokenOffsetFrom72hMs: 24 * 60 * 60 * 1000,
        suppressionOffsetMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-sup-acc",
      });
      expect(acc.caught).toMatchObject({
        status: 409,
        code: "MATCHING_SUPPRESSED",
      });
      expect(acc.acceptCalls).toBe(0);
      expect(acc.txLog).not.toContain("cas:dispatched");

      const bcast = await runR17TScenario({
        action: "broadcast",
        tokenOffsetFrom72hMs: 24 * 60 * 60 * 1000,
        suppressionOffsetMs: 1000,
        advanceOnLockOrderMs: 1100,
        externalOrderId: "r17t-sup-bcast",
      });
      expect(bcast.caught).toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });
      expect(bcast.storedOrder?.status).toBe("received");
    }

    // 4. Positive controls (+500ms, staying before +1000ms boundaries) -> succeed with proper lock order & post-commit accept
    {
      const acc = await runR17TScenario({
        action: "accept",
        tokenOffsetFrom72hMs: 1000,
        leaveOffsetMs: 1000,
        suppressionOffsetMs: 1000,
        advanceOnLockOrderMs: 500,
        externalOrderId: "r17t-ctrl-acc",
      });
      expect(acc.caught).toBeNull();
      expect((acc.outcome as { data: { outcome: string } }).data.outcome).toBe(
        "accept_pending",
      );
      expect(acc.acceptCalls).toBe(1);
      expect(acc.inTxWaitingObserved).toBe(0);
      expect(acc.txLog.indexOf("lock:driver")).toBeLessThan(
        acc.txLog.indexOf("lock:presence"),
      );
      expect(acc.txLog.indexOf("lock:presence")).toBeLessThan(
        acc.txLog.indexOf("lock:order"),
      );
      expect(acc.txLog.indexOf("tx:COMMIT")).toBeLessThan(
        acc.txLog.indexOf("adapter:accept"),
      );

      const rej = await runR17TScenario({
        action: "reject",
        tokenOffsetFrom72hMs: 1000,
        leaveOffsetMs: 1000,
        advanceOnLockOrderMs: 500,
        externalOrderId: "r17t-ctrl-rej",
      });
      expect(rej.caught).toBeNull();
      expect((rej.outcome as { data: { outcome: string } }).data.outcome).toBe(
        "rejected",
      );

      const bcast = await runR17TScenario({
        action: "broadcast",
        tokenOffsetFrom72hMs: 1000,
        leaveOffsetMs: 1000,
        suppressionOffsetMs: 1000,
        advanceOnLockOrderMs: 500,
        externalOrderId: "r17t-ctrl-bcast",
      });
      expect(bcast.caught).toBeNull();
      expect(
        (bcast.outcome as { candidateDriverIds: string[] }).candidateDriverIds,
      ).toEqual([driverA]);
    }
  });

  it("loads V0012 driver/vehicle/contract/policy/exclusivity/supply-pair through RegulatoryRegistryRepository so dynamic testDriverId passes broadcastOrder and serializes broadcast vs setOffline (R17-P)", async () => {
    const testDriverId = "drv-pg-r16a-unit-001";
    const testVehicleId = "veh-pg-r16a-unit-001";
    const testPlateNo = "PG-UNIT001";
    const testContractId = "ctr-pg-r16a-unit-001";
    const testPolicyId = "pol-pg-r16a-unit-001";
    const idObj: BootstrapRequestIdentity = {
      ...driverIdentity(testDriverId),
      scopes: ["dispatch:read", "driver:read", "driver:write"],
    };
    const validExpiry = new Date(
      Date.now() + 96 * 60 * 60 * 1000,
    ).toISOString();
    const futureIso = new Date(
      Date.now() + 365 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const nowIso = new Date().toISOString();

    const storedDrivers = new Map<string, Record<string, unknown>>();
    const storedVehicles = new Map<string, Record<string, unknown>>();
    const storedSupplyPairs = new Map<string, Record<string, unknown>>();
    const storedContracts = new Map<string, Record<string, unknown>>();
    const storedPolicies = new Map<string, Record<string, unknown>>();
    const storedExclusivities = new Map<string, Record<string, unknown>>();
    const storedPresence = new Map<string, Record<string, unknown>>();
    const storedOrders = new Map<string, Record<string, unknown>>();

    const executeSql = (sql: string, params?: unknown[]) => {
      if (
        /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|ROLLBACK\s+TO\s+SAVEPOINT)/i.test(
          sql.trim(),
        )
      ) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO reg.phase1_registry_drivers")) {
        storedDrivers.set(
          String(params?.[0]),
          JSON.parse(String(params?.[5])) as Record<string, unknown>,
        );
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO reg.phase1_registry_vehicles")) {
        storedVehicles.set(
          String(params?.[0]),
          JSON.parse(String(params?.[6])) as Record<string, unknown>,
        );
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO reg.phase1_registry_supply_pairs")) {
        storedSupplyPairs.set(
          String(params?.[0]),
          JSON.parse(String(params?.[5])) as Record<string, unknown>,
        );
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO reg.phase1_registry_contracts")) {
        storedContracts.set(
          String(params?.[0]),
          JSON.parse(String(params?.[5])) as Record<string, unknown>,
        );
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO reg.phase1_registry_policies")) {
        storedPolicies.set(
          String(params?.[0]),
          JSON.parse(String(params?.[5])) as Record<string, unknown>,
        );
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO reg.phase1_registry_exclusivities")) {
        storedExclusivities.set(
          String(params?.[0]),
          JSON.parse(String(params?.[4])) as Record<string, unknown>,
        );
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("WITH vehicles AS MATERIALIZED")) {
        const bucket = String(params?.[0]);
        const vehicles = [...storedVehicles.values()].filter((v) =>
          Array.isArray(v.supportedServiceBuckets)
            ? (v.supportedServiceBuckets as string[]).includes(bucket)
            : false,
        );
        const vehicleIds = new Set(vehicles.map((v) => String(v.vehicleId)));
        const pairs = [...storedSupplyPairs.values()].filter((p) =>
          vehicleIds.has(String(p.vehicleId)),
        );
        const driverIds = new Set(pairs.map((p) => String(p.driverId)));
        const drivers = [...storedDrivers.values()].filter((d) =>
          driverIds.has(String(d.driverId)),
        );
        const contracts = [...storedContracts.values()].filter((c) =>
          vehicleIds.has(String(c.vehicleId)),
        );
        const policies = [...storedPolicies.values()].filter((p) =>
          vehicleIds.has(String(p.vehicleId)),
        );
        const exclusivities = [...storedExclusivities.values()].filter((e) =>
          vehicleIds.has(String(e.vehicleId)),
        );
        const wrap = (arr: Record<string, unknown>[]) =>
          arr.map((record) => ({ record }));
        return {
          rows: [
            {
              vehicles: vehicles.map((record) => ({
                vehicle_id: record.vehicleId,
                record,
                canonical_vehicle_id: null,
                license_class: null,
                vehicle_form: null,
              })),
              drivers: wrap(drivers),
              pairs: wrap(pairs),
              contracts: wrap(contracts),
              policies: wrap(policies),
              exclusivities: wrap(exclusivities),
              disclosures: [],
              credentials: [],
              locations: [],
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM reg.phase1_registry_vehicles")) {
        return {
          rows: [...storedVehicles.values()].map((record) => ({ record })),
          rowCount: storedVehicles.size,
        };
      }
      if (
        sql.includes("FROM reg.phase1_registry_drivers") &&
        sql.includes("FOR UPDATE")
      ) {
        return {
          rows: [{ driver_id: String(params?.[0] ?? testDriverId) }],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM reg.phase1_registry_drivers")) {
        return {
          rows: [...storedDrivers.values()].map((record) => ({ record })),
          rowCount: storedDrivers.size,
        };
      }
      if (sql.includes("FROM reg.phase1_registry_supply_pairs")) {
        return {
          rows: [...storedSupplyPairs.values()].map((record) => ({ record })),
          rowCount: storedSupplyPairs.size,
        };
      }
      if (sql.includes("FROM reg.phase1_registry_contracts")) {
        return {
          rows: [...storedContracts.values()].map((record) => ({ record })),
          rowCount: storedContracts.size,
        };
      }
      if (sql.includes("FROM reg.phase1_registry_policies")) {
        return {
          rows: [...storedPolicies.values()].map((record) => ({ record })),
          rowCount: storedPolicies.size,
        };
      }
      if (sql.includes("FROM reg.phase1_registry_exclusivities")) {
        return {
          rows: [...storedExclusivities.values()].map((record) => ({ record })),
          rowCount: storedExclusivities.size,
        };
      }
      if (sql.includes("ops.phase1_driver_matching_suppressions")) {
        if (sql.includes("EXISTS (")) {
          return { rows: [{ held: false }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("ops.phase1_platform_presence")) {
        if (sql.includes("INSERT INTO ops.phase1_platform_presence")) {
          const pDriverId = String(params?.[0]);
          const pPlatformCode = String(params?.[1]);
          const rawJson = params?.[10];
          const parsedRecord =
            typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
          const row = {
            driver_id: pDriverId,
            platform_code: pPlatformCode,
            account_id: params?.[2] ?? null,
            online_status: String(params?.[3] ?? "offline"),
            eligibility: String(params?.[4] ?? "pending"),
            token_expires_at: params?.[5] ?? null,
            reauth_required: Boolean(params?.[6]),
            last_online_at: params?.[7] ?? null,
            last_offline_at: params?.[8] ?? null,
            last_heartbeat_at: params?.[9] ?? null,
            updated_at: new Date().toISOString(),
            record: parsedRecord,
          };
          storedPresence.set(`${pDriverId}:${pPlatformCode}`, row);
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes("UPDATE ops.phase1_platform_presence")) {
          const pDriverId = String(params?.[0]);
          const pPlatformCode = String(params?.[1]);
          const existing = storedPresence.get(`${pDriverId}:${pPlatformCode}`);
          if (!existing) return { rows: [], rowCount: 0 };
          const nextStatus = sql.includes("online_status = 'online'")
            ? "online"
            : sql.includes("online_status = 'offline'")
              ? "offline"
              : String(existing.online_status);
          const hasExplicitExpiry = params && params.length >= 9;
          const nextTokenExpiry = hasExplicitExpiry
            ? params[3]
            : existing.token_expires_at;
          const nextReauthRequired = hasExplicitExpiry
            ? Boolean(params[4])
            : Boolean(existing.reauth_required);
          const existingRec =
            typeof existing.record === "string"
              ? (JSON.parse(existing.record) as Record<string, unknown>)
              : { ...(existing.record as Record<string, unknown>) };
          const updatedRow = {
            ...existing,
            online_status: nextStatus,
            token_expires_at: nextTokenExpiry,
            reauth_required: nextReauthRequired,
            updated_at: new Date().toISOString(),
            record: {
              ...existingRec,
              status: nextStatus,
              reauthRequired: nextReauthRequired,
              tokenExpiresAt: nextTokenExpiry ? String(nextTokenExpiry) : null,
            },
          };
          storedPresence.set(`${pDriverId}:${pPlatformCode}`, updatedRow);
          return { rows: [updatedRow], rowCount: 1 };
        }
        if (sql.includes("SELECT driver_id, platform_code")) {
          const pDriverId = String(params?.[0]);
          const rows = [...storedPresence.values()].filter(
            (row) => row.driver_id === pDriverId,
          );
          return { rows, rowCount: rows.length };
        }
      }
      if (sql.includes("INSERT INTO ops.phase1_forwarded_orders")) {
        const mirrorOrderId = String(params?.[0]);
        const incoming = JSON.parse(String(params?.[6])) as Record<
          string,
          unknown
        >;
        storedOrders.set(mirrorOrderId, incoming);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO ops.phase1_adapter_health")) {
        return { rows: [], rowCount: 1 };
      }
      const handled = handleForwardedOrderClaimAndReadbackQuery(sql, params, {
        get: (id) => storedOrders.get(id),
        set: (id, rec) => storedOrders.set(id, rec),
        values: () => storedOrders.values(),
      });
      return handled ?? { rows: [], rowCount: 0 };
    };

    class MockPgClient extends EventEmitter {
      connect(cb?: (err?: Error | null) => void) {
        queueMicrotask(() => cb?.(null));
      }
      query(
        textOrConfig: string | { text: string; values?: unknown[] },
        valuesOrCb?: unknown[] | ((err: Error | null, res?: unknown) => void),
        maybeCb?: (err: Error | null, res?: unknown) => void,
      ) {
        const sql =
          typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
        const values = Array.isArray(valuesOrCb)
          ? valuesOrCb
          : typeof textOrConfig === "object"
            ? textOrConfig.values
            : undefined;
        const cb = typeof valuesOrCb === "function" ? valuesOrCb : maybeCb;
        const promise = new Promise((resolve) => {
          setImmediate(() => resolve(executeSql(sql, values)));
        });
        if (cb) {
          promise.then(
            (res) => cb(null, res),
            (err) => cb(err as Error),
          );
          return undefined;
        }
        return promise;
      }
      end(cb?: (err?: Error | null) => void) {
        queueMicrotask(() => cb?.(null));
      }
    }

    const pool = new Pool({
      max: 1,
      connectionTimeoutMillis: 250,
      Client: MockPgClient as never,
    });
    const db = new DatabaseService(pool);
    const registries: RegulatoryRegistryService[] = [];

    const buildRuntime = async (loadSupply: boolean) => {
      const auditNotificationService = new AuditNotificationService();
      const registryRepo = new RegulatoryRegistryRepository(db);
      const regulatoryRegistryService = new RegulatoryRegistryService(
        undefined,
        auditNotificationService,
        new DriverProfileService(auditNotificationService),
        registryRepo,
      );
      registries.push(regulatoryRegistryService);
      if (loadSupply) {
        await regulatoryRegistryService.onModuleInit();
        await regulatoryRegistryService.prepareDispatchSupply("standard_taxi");
      }
      const forwarderRepository = new ForwarderRepository(db);
      const presenceRepository = new PlatformPresenceRepository(db);
      const driverLeaveRepository = new DriverLeaveRepository(db);
      const driverLeaveService = new DriverLeaveService(driverLeaveRepository);
      const sandboxAdapter = new SandboxAdapter();
      const forwarderService = new ForwarderService(
        regulatoryRegistryService,
        auditNotificationService,
        [sandboxAdapter],
        forwarderRepository,
      );
      await forwarderService.onModuleInit();
      const presenceService = new PlatformPresenceService(
        presenceRepository,
        forwarderService,
        driverLeaveService,
        sandboxAdapter,
      );
      const presenceController = new PlatformPresenceController(
        presenceService,
        auditNotificationService,
      );
      const controller = new ForwarderController(
        forwarderService,
        auditNotificationService,
        regulatoryRegistryService,
        presenceService,
      );
      return {
        regulatoryRegistryService,
        forwarderService,
        presenceController,
        controller,
      };
    };

    try {
      // 1. Pre-fix symptom: driver-only row without V0012 supply pairing/loading -> 400 before TX
      const unseeded = await buildRuntime(false);
      const boundPre = await unseeded.presenceController.bindAccount(
        idObj,
        { platformCode: "forwarder_sandbox" },
        undefined,
        "req-r17p-bind-pre",
      );
      await unseeded.presenceController.setOnline(
        idObj,
        {
          platformCode: "forwarder_sandbox",
          tokenExpiresAt: validExpiry,
          expectedAccountId: boundPre.data.accountId,
          expectedBindingEpoch: boundPre.data.bindingEpoch,
        },
        undefined,
        "req-r17p-on-pre",
      );
      const preOrder = await unseeded.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "ext-r17p-pre",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r17p-ing-pre",
      );
      await expect(
        unseeded.forwarderService.broadcastOrder(
          preOrder.mirrorOrderId,
          { candidateDriverIds: [testDriverId] },
          "req-r17p-bcast-pre",
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
      });

      // 2. Full V0012 seeding + onModuleInit/prepareDispatchSupply -> candidate eligible, broadcast & accept succeed, broadcast vs setOffline consistent
      await new RegulatoryRegistryRepository(db).persistChanges({
        drivers: [
          {
            driverId: testDriverId,
            name: "PG R16A Driver",
            supportedServiceBuckets: ["standard_taxi", "business_dispatch"],
            workState: "available",
            licensesValid: true,
            licenseExpiry: futureIso,
            professionalDriverLicenseExpiry: futureIso,
            taxiDriverRegistrationExpiry: futureIso,
            lifecycleStatus: "active",
            eligibilityBlockedReasons: [],
            dispatchEligible: true,
            createdAt: nowIso,
            updatedAt: nowIso,
            activatedAt: nowIso,
            suspendedAt: null,
            retiredAt: null,
            profileUpdatedAt: null,
            deviceBindings: [],
          },
        ],
        vehicles: [
          {
            vehicleId: testVehicleId,
            plateNo: testPlateNo,
            licenseType: "multi_purpose_taxi",
            operatingArea: "taichung-port",
            supportedServiceBuckets: ["standard_taxi", "business_dispatch"],
            dispatchableFlag: true,
            exclusivityApproved: true,
            insuranceStatus: "valid",
            createdAt: nowIso,
            updatedAt: nowIso,
            supplyLifecycle: {
              contract: {
                contractId: testContractId,
                lifecycleStatus: "active",
                startAt: "2026-01-01T00:00:00.000Z",
                endAt: futureIso,
                updatedAt: nowIso,
              },
              insurance: {
                policyId: testPolicyId,
                lifecycleStatus: "active",
                startAt: "2026-01-01T00:00:00.000Z",
                endAt: futureIso,
                updatedAt: nowIso,
              },
              exclusivity: {
                lifecycleStatus: "active",
                declarationStatus: "submitted",
                declarationFileId: "file-pg-unit-001",
                reviewStatus: "approved",
                operatorId: "partner-pg-unit",
                providerName: "Acme Dispatch",
                effectiveStart: "2026-01-01T00:00:00.000Z",
                effectiveEnd: futureIso,
                reviewedAt: "2026-01-01T00:00:00.000Z",
                updatedAt: nowIso,
              },
              dispatch: {
                eligible: true,
                blockedReasons: [],
                evaluatedAt: nowIso,
              },
              offboarding: {
                status: "none",
                reason: null,
                requestedAt: null,
                effectiveAt: null,
                completedAt: null,
                requestedBy: null,
                debrandingRequired: false,
                debrandingStatus: "not_required",
                debrandingDueAt: null,
                debrandingCompletedAt: null,
                debrandingTicketId: null,
                notes: null,
              },
              lastTrace: null,
            },
          },
        ],
        contracts: [
          {
            contractId: testContractId,
            vehicleId: testVehicleId,
            partnerId: "partner-pg-unit",
            partnerType: "enterprise_partner",
            contractType: "service_fleet_contract",
            operatingAreaId: "taichung-port",
            serviceScope: "standard_taxi",
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: futureIso,
            status: "active",
            lifecycleStatus: "active",
            approvedBy: "platform-admin-demo-001",
            approvedAt: "2026-01-01T00:00:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        policies: [
          {
            policyId: testPolicyId,
            vehicleId: testVehicleId,
            policyNo: "POL-PG-UNIT-001",
            insuranceType: "passenger_liability",
            insurerName: "Demo Insurance",
            coverageAmount: 3000000,
            startAt: "2026-01-01T00:00:00.000Z",
            endAt: futureIso,
            status: "active",
            lifecycleStatus: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        exclusivities: [
          {
            vehicleId: testVehicleId,
            declarationStatus: "submitted",
            declarationFileId: "file-pg-unit-001",
            reviewStatus: "approved",
            lifecycleStatus: "active",
            reviewerId: "platform-admin-demo-001",
            reviewedAt: "2026-01-01T00:00:00.000Z",
            exclusiveOperatorId: "partner-pg-unit",
            exclusiveProviderName: "Acme Dispatch",
            effectiveStart: "2026-01-01T00:00:00.000Z",
            effectiveEnd: futureIso,
            terminationReason: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        supplyPairs: [
          {
            vehicleId: testVehicleId,
            driverId: testDriverId,
            etaMinutes: 8,
          },
        ],
      });

      const writer = await buildRuntime(true);
      const peer = await buildRuntime(true);
      expect(
        writer.regulatoryRegistryService
          .getEligibleCandidates("standard_taxi")
          .some((c) => c.driverId === testDriverId),
      ).toBe(true);

      const bcastOk = await writer.forwarderService.broadcastOrder(
        preOrder.mirrorOrderId,
        { candidateDriverIds: [testDriverId] },
        "req-r17p-bcast-ok",
      );
      expect(bcastOk.candidateDriverIds).toEqual([testDriverId]);

      const accOk = await writer.controller.acceptForwardedOrder(
        preOrder.mirrorOrderId,
        idObj,
        { expectedOfferEpoch: 1 } as never,
        "req-r17p-acc-ok",
      );
      expect(accOk.data.outcome).toBe("accept_pending");

      const raceOrder = await writer.forwarderService.ingestExternalOrder(
        {
          ...FORWARDER_SANDBOX_FIXTURES.inboundOrder,
          externalOrderId: "ext-r17p-race",
          payload: {
            ...FORWARDER_SANDBOX_FIXTURES.inboundOrder.payload,
            serviceBucket: "standard_taxi",
          },
        },
        "req-r17p-ing-race",
      );
      const [bcastRace, offRace] = await Promise.allSettled([
        writer.forwarderService.broadcastOrder(
          raceOrder.mirrorOrderId,
          { candidateDriverIds: [testDriverId] },
          "req-r17p-race-bcast",
        ),
        peer.presenceController.setOffline(
          idObj,
          {
            platformCode: "forwarder_sandbox",
            expectedAccountId: boundPre.data.accountId,
            expectedBindingEpoch: boundPre.data.bindingEpoch,
          },
          undefined,
          "req-r17p-race-off",
        ),
      ]);
      expect(offRace.status).toBe("fulfilled");
      if (bcastRace.status === "fulfilled") {
        expect(bcastRace.value.candidateDriverIds).toEqual([testDriverId]);
        await expect(
          writer.controller.acceptForwardedOrder(
            raceOrder.mirrorOrderId,
            idObj,
            { expectedOfferEpoch: 1 } as never,
            "req-r17p-race-acc-after-off",
          ),
        ).rejects.toMatchObject({
          status: 403,
          code: "ACTION_NOT_AUTHORIZED",
        });
      } else {
        expect(bcastRace.reason).toMatchObject({
          status: 400,
          code: "NO_ELIGIBLE_FORWARDER_CANDIDATES",
        });
      }
    } finally {
      for (const reg of registries) {
        await reg.onModuleDestroy();
      }
      await db.onModuleDestroy();
    }
  });
});
