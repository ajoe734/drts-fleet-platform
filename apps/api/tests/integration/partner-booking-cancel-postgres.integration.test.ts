import { randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import type { OwnedOrderRecord } from "@drts/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { IdempotencyRepository } from "../../src/common/idempotency/idempotency.repository";
import { IdempotencyService } from "../../src/common/idempotency/idempotency.service";
import { OpsDispatchEventsService } from "../../src/common/ops-dispatch-events.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { ServiceProductService } from "../../src/modules/service-product/service-product.service";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";
import { TenantPartnerRepository } from "../../src/modules/tenant-partner/tenant-partner.repository";

// R3: selected by the existing hosted integration job, after `pnpm db:migrate`.
// No DDL, replacement schema, or mocked cancellation/ownership/idempotency logic.
// Partner master data is supplied by the real in-memory TenantPartnerService;
// this suite tests durable booking/cancellation, not issuer JWT/HTTP or quota DB.
describe.runIf(
  process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_JOB === "integration",
)("partner booking cancel on the formally migrated PostgreSQL schema", () => {
  const databases: DatabaseService[] = [];
  const partnersToClose: TenantPartnerService[] = [];
  const events: {
    tasks: OwnedMobilityTaskEventsService;
    ops: OpsDispatchEventsService;
  }[] = [];
  const tenants: string[] = [];

  function connection() {
    expect(
      process.env.DATABASE_URL,
      "hosted integration requires migrated PostgreSQL",
    ).toBeTruthy();
    const database = new DatabaseService();
    databases.push(database);
    expect(database.isEnabled()).toBe(true);
    return database;
  }

  function instance(database: DatabaseService, partners: TenantPartnerService) {
    const audit = new AuditNotificationService();
    const products = new ServiceProductService(audit);
    products.createServiceProduct({
      serviceProductType: "travel_agency_transfer",
      displayName: "SIM cancel PG product",
      timing: "reservation",
      active: true,
      allowedLicenseTypes: ["business_vehicle"],
      defaultBillingMode: "partner_settlement",
      defaultProofRequirements: ["photo"],
      fixedFareAllowed: true,
      meterRequired: false,
    });
    const emitter = new EventEmitter2();
    const tasks = new OwnedMobilityTaskEventsService(emitter);
    const ops = new OpsDispatchEventsService(emitter);
    events.push({ tasks, ops });
    return new OwnedMobilityService(
      {} as never,
      audit,
      new CallcenterService(audit),
      tasks,
      ops,
      new OwnedMobilityRepository(database),
      partners,
      undefined,
      products,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new IdempotencyService(new IdempotencyRepository(database)),
    );
  }

  async function fixture() {
    const database = connection();
    const tenantId = randomUUID();
    tenants.push(tenantId);
    const partners = new TenantPartnerService(new AuditNotificationService());
    partnersToClose.push(partners);
    const marker = randomUUID();
    const entry = await partners.createPlatformPartnerEntry({
      tenantId,
      partnerCode: "cancel_pg_" + marker.replaceAll("-", ""),
      partnerType: "travel_agency",
      programId: randomUUID(),
      entrySlug: "cancel-pg-" + marker,
      displayName: "SIM cancel PG entry",
      businessDispatchSubtype: "travel_agency_transfer",
      authMode: "partner_api_key",
      eligibilityMode: "none",
      status: "active",
      activeFlag: true,
    });
    const subject = randomUUID();
    const owner: BootstrapRequestIdentity = {
      authMode: "jwt_bearer",
      actorType: "referral_passenger",
      actorId: subject,
      drtsPassengerId: subject,
      realm: "partner",
      tenantId,
      partnerId: entry.partnerId,
      partnerProgramId: entry.programId,
      partnerEntrySlug: entry.entrySlug,
      roleFamilies: ["partner"],
      roles: ["referral_passenger"],
      scopes: ["partner:book"],
      requestId: null,
    };
    const writer = instance(database, partners);
    // The BFF sends contact data without passengerId. Production creation
    // must stamp the verified subject, and that binding must survive restart.
    const created = await writer.createTenantBooking(
      {
        businessDispatchSubtype: "travel_agency_transfer",
        partnerEntrySlug: entry.entrySlug,
        idempotencyKey: "create-" + randomUUID(),
        reservationWindowStart: "2099-06-05T02:00:00.000Z",
        reservationWindowEnd: "2099-06-05T03:00:00.000Z",
        pickup: { address: "SIM PG pickup" },
        dropoff: { address: "SIM PG dropoff" },
        passenger: { name: "SIM PG passenger", phone: "0912000032" },
        partnerBookingDetails: {
          subtype: "travel_agency_transfer",
          groupCode: "SIM-PG-CANCEL",
          groupSize: 1,
          itineraryLink: "https://travel.example.test/cancel",
          rosterPassengers: ["SIM PG passenger"],
          meetingPoint: "SIM PG meeting point",
        },
      },
      tenantId,
      owner,
    );
    const repository = new OwnedMobilityRepository(database);
    await vi.waitFor(async () => {
      expect(await repository.findOrderById(created.orderId)).toMatchObject({
        bookingId: created.bookingId,
        tenantId,
        passenger: { passengerId: subject },
      });
      expect(
        (
          await database.query(
            "SELECT record FROM ops.phase1_dispatch_trace_logs WHERE order_id = $1",
            [created.orderId],
          )
        ).rows,
      ).toHaveLength(2);
    });
    return {
      database,
      repository,
      partners,
      tenantId,
      owner,
      created,
      cold: () => {
        const database = connection();
        // Cancellation's quota-release collaborator also uses the formal
        // repository. This fixture has no consumption, so it releases none.
        const durablePartners = new TenantPartnerService(
          new AuditNotificationService(),
          new TenantPartnerRepository(database),
        );
        partnersToClose.push(durablePartners);
        return instance(database, durablePartners);
      },
    };
  }

  async function snapshot(database: DatabaseService, orderId: string) {
    const order = await database.query(
      "SELECT * FROM ops.phase1_owned_orders WHERE order_id = $1",
      [orderId],
    );
    const traces = await database.query(
      "SELECT * FROM ops.phase1_dispatch_trace_logs WHERE order_id = $1 ORDER BY trace_id",
      [orderId],
    );
    const outbox = await database.query(
      "SELECT * FROM ops.consumer_notification_outbox WHERE order_id = $1 ORDER BY outbox_id",
      [orderId],
    );
    const keys = await database.query(
      "SELECT * FROM ops.idempotency_records WHERE scope = $1 OR scope LIKE $2 ORDER BY scope, idempotency_key",
      [
        "partner_bookings:cancel:" + orderId,
        "partner_bookings:cancel:" + orderId + ":%",
      ],
    );
    return {
      order: order.rows,
      traces: traces.rows,
      outbox: outbox.rows,
      keys: keys.rows,
    };
  }

  afterEach(async () => {
    try {
      const database = databases[0];
      if (database)
        for (const tenantId of tenants) {
          await database.query(
            "DELETE FROM ops.consumer_notification_outbox WHERE order_id IN (SELECT order_id FROM ops.phase1_owned_orders WHERE tenant_id = $1)",
            [tenantId],
          );
          await database.query(
            "DELETE FROM ops.phase1_dispatch_trace_logs WHERE order_id IN (SELECT order_id FROM ops.phase1_owned_orders WHERE tenant_id = $1)",
            [tenantId],
          );
          await database.query(
            "DELETE FROM ops.idempotency_records WHERE tenant_id = $1",
            [tenantId],
          );
          await database.query(
            "DELETE FROM ops.phase1_owned_orders WHERE tenant_id = $1",
            [tenantId],
          );
        }
    } finally {
      tenants.length = 0;
      for (const event of events.splice(0)) {
        await event.tasks.onModuleDestroy();
        await event.ops.onModuleDestroy();
      }
      for (const partners of partnersToClose.splice(0))
        await partners.onModuleDestroy();
      for (const database of databases.splice(0))
        await database.onModuleDestroy();
    }
  });

  it.each(["requested", "none"] as const)(
    "cancels a persisted order with hold status %s and replays the same response after restart",
    async (holdStatus) => {
      const f = await fixture();
      const key = "cancel-" + randomUUID();
      const command = { reason: "partner_requested_cancel" };
      if (holdStatus === "none") {
        const order = await f.repository.findOrderById(f.created.orderId);
        if (!order) throw new Error("Expected the persisted booking fixture");
        // Older ready-for-dispatch bookings can have no active reservation hold.
        await f.repository.persistChanges({
          orders: [
            {
              ...order,
              status: "ready_for_dispatch",
              reservationHoldStatus: "none",
              reservationHoldId: null,
              reservationHoldExpiresAt: null,
            },
          ],
        });
        const before = await snapshot(f.database, f.created.orderId);
        const otherPassenger = randomUUID();
        await expect(
          f.cold().cancelPartnerBooking(
            f.tenantId,
            f.created.bookingId,
            command,
            {
              ...f.owner,
              actorId: otherPassenger,
              drtsPassengerId: otherPassenger,
            },
            undefined,
            key,
          ),
        ).rejects.toMatchObject({
          status: 403,
          code: "PARTNER_SCOPE_MISMATCH",
        });
        expect(await snapshot(f.database, f.created.orderId)).toEqual(before);
      }
      const first = await f
        .cold()
        .cancelPartnerBooking(
          f.tenantId,
          f.created.bookingId,
          command,
          f.owner,
          undefined,
          key,
        );
      expect(first).toMatchObject({
        bookingId: f.created.bookingId,
        orderId: f.created.orderId,
        status: "cancelled",
      });
      expect(await f.repository.findOrderById(f.created.orderId)).toMatchObject(
        {
          status: "cancelled",
          cancelReason: command.reason,
          passenger: { passengerId: f.owner.drtsPassengerId },
          reservationHoldStatus: holdStatus === "none" ? "none" : "released",
        },
      );
      expect(
        await f
          .cold()
          .resolvePersistedTenantBooking(
            f.tenantId,
            f.created.bookingId,
            f.owner,
          ),
      ).toEqual(first);
      const before = await snapshot(f.database, f.created.orderId);
      expect(
        before.traces.filter((row) => row.event_type === "order.cancelled"),
      ).toHaveLength(1);
      expect(before.keys).toHaveLength(1);
      expect(before.keys[0]).toMatchObject({
        status: "completed",
        actor_id: f.owner.actorId,
        tenant_id: f.tenantId,
      });
      const replay = await f
        .cold()
        .cancelPartnerBooking(
          f.tenantId,
          f.created.bookingId,
          command,
          f.owner,
          undefined,
          key,
        );
      expect(replay).toEqual(first);
      expect(await snapshot(f.database, f.created.orderId)).toEqual(before);
      await expect(
        f
          .cold()
          .cancelPartnerBooking(
            f.tenantId,
            f.created.bookingId,
            { reason: "different" },
            f.owner,
            undefined,
            key,
          ),
      ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
      await expect(
        f
          .cold()
          .cancelPartnerBooking(
            f.tenantId,
            f.created.bookingId,
            command,
            f.owner,
            undefined,
            "another-key",
          ),
      ).rejects.toMatchObject({ status: 409, code: "ORDER_NOT_CANCELABLE" });
      expect(await snapshot(f.database, f.created.orderId)).toEqual(before);
    },
  );

  it("does not replay the owning passenger's cached result to a different authorized partner-key actor", async () => {
    const f = await fixture();
    const command = { reason: "partner_requested_cancel" };
    const key = "same-key-two-actors";
    await f
      .cold()
      .cancelPartnerBooking(
        f.tenantId,
        f.created.bookingId,
        command,
        f.owner,
        undefined,
        key,
      );
    const before = await snapshot(f.database, f.created.orderId);
    await expect(
      f.cold().cancelPartnerBooking(
        f.tenantId,
        f.created.bookingId,
        command,
        {
          ...f.owner,
          actorType: "partner_api_key",
          actorId: "SIM-authorized-partner-key",
          drtsPassengerId: undefined,
          roles: ["partner"],
        },
        undefined,
        key,
      ),
    ).rejects.toMatchObject({ status: 409, code: "ORDER_NOT_CANCELABLE" });
    expect(await snapshot(f.database, f.created.orderId)).toEqual(before);
  });

  it.each(["tenant", "partner", "program", "entry", "subject"] as const)(
    "rejects another %s before cancellation and before cached-result replay, preserving all durable state",
    async (boundary) => {
      const f = await fixture();
      const wrong = { ...f.owner };
      if (boundary === "tenant") wrong.tenantId = randomUUID();
      if (boundary === "partner") wrong.partnerId = randomUUID();
      if (boundary === "program") wrong.partnerProgramId = randomUUID();
      if (boundary === "entry")
        wrong.partnerEntrySlug = "other-" + randomUUID();
      if (boundary === "subject") {
        wrong.actorId = randomUUID();
        wrong.drtsPassengerId = wrong.actorId;
      }
      const key = "cancel-" + randomUUID();
      const command = { reason: "partner_requested_cancel" };
      for (const cancelled of [false, true]) {
        if (cancelled)
          await f
            .cold()
            .cancelPartnerBooking(
              f.tenantId,
              f.created.bookingId,
              command,
              f.owner,
              undefined,
              key,
            );
        const before = await snapshot(f.database, f.created.orderId);
        await expect(
          f
            .cold()
            .cancelPartnerBooking(
              f.tenantId,
              f.created.bookingId,
              command,
              wrong,
              undefined,
              key,
            ),
        ).rejects.toMatchObject({
          status: 403,
          code: "PARTNER_SCOPE_MISMATCH",
        });
        expect(await snapshot(f.database, f.created.orderId)).toEqual(before);
      }
    },
  );

  it.each(["legacy_owner", "cutoff", "completed"] as const)(
    "rejects %s after cold loading the production repository, preserving the order and side effects",
    async (scenario) => {
      const f = await fixture();
      const stored = await f.repository.findOrderById(f.created.orderId);
      expect(stored).not.toBeNull();
      const order = stored as OwnedOrderRecord;
      // Historical/state fixtures go through the production persistence API;
      // cancellation itself is always the real service and locked PG path.
      const patch =
        scenario === "legacy_owner"
          ? { passenger: { ...order.passenger, passengerId: null } }
          : scenario === "completed"
            ? { status: "completed" as const }
            : {
                createdAt: "2020-01-01T00:00:00.000Z",
                cancelableUntil: "2020-01-02T00:00:00.000Z",
              };
      await f.repository.withTransaction((tx) =>
        f.repository.persistOrderWorkflow(tx, {
          orders: [{ ...order, ...patch }],
        }),
      );
      const before = await snapshot(f.database, order.orderId);
      await expect(
        f
          .cold()
          .cancelPartnerBooking(
            f.tenantId,
            f.created.bookingId,
            {},
            f.owner,
            undefined,
            "reject-" + randomUUID(),
          ),
      ).rejects.toMatchObject(
        scenario === "legacy_owner"
          ? { status: 403, code: "PARTNER_SCOPE_MISMATCH" }
          : { status: 409, code: "ORDER_NOT_CANCELABLE" },
      );
      expect(await snapshot(f.database, order.orderId)).toEqual(before);
    },
  );
});
