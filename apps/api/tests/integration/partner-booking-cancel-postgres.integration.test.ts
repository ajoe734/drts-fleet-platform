import { randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { describe, expect, it } from "vitest";

import type { BootstrapRequestIdentity } from "../../src/common/auth";
import { DatabaseService } from "../../src/common/db";
import { IdempotencyRepository } from "../../src/common/idempotency/idempotency.repository";
import { IdempotencyService } from "../../src/common/idempotency/idempotency.service";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { CallcenterService } from "../../src/modules/callcenter/callcenter.service";
import { OwnedMobilityTaskEventsService } from "../../src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityRepository } from "../../src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import { buildOrderFixture } from "./voice-order-fixture";

// ci-integ / integration applies the project's migrations before invoking this suite.
describe("partner cancellation on migrated PostgreSQL", () => {
  it.runIf(
    process.env.GITHUB_ACTIONS === "true" &&
      process.env.GITHUB_JOB === "integration",
  )(
    "preserves the original order on rejection and persists one cancellation across service restarts",
    async () => {
      expect(
        process.env.DATABASE_URL,
        "hosted integration requires migrated PostgreSQL",
      ).toBeTruthy();
      const db = new DatabaseService();
      const tenantId = randomUUID();
      const orderId = randomUUID();
      const bookingId = "booking-" + randomUUID();
      const passengerId = randomUUID();
      const key = randomUUID();
      const scope = "partner_bookings:cancel:" + orderId;
      const owner = {
        authMode: "referral_bearer",
        actorType: "referral_passenger",
        actorId: passengerId,
        drtsPassengerId: passengerId,
        realm: "partner",
        tenantId,
        partnerId: randomUUID(),
        partnerProgramId: randomUUID(),
        partnerEntrySlug: "sim-cancel-" + randomUUID(),
        roleFamilies: ["partner"],
        roles: ["referral_passenger"],
        scopes: ["partner:book"],
        requestId: null,
      } satisfies BootstrapRequestIdentity;
      const repo = new OwnedMobilityRepository(db);
      const idem = new IdempotencyRepository(db);
      const taskEvents = new OwnedMobilityTaskEventsService(
        new EventEmitter2(),
      );
      // New service and repository objects have empty in-process projections.
      const coldService = () => {
        const audit = new AuditNotificationService();
        return new OwnedMobilityService(
          {} as never,
          audit,
          new CallcenterService(audit),
          taskEvents,
          undefined,
          new OwnedMobilityRepository(db),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          new IdempotencyService(new IdempotencyRepository(db)),
        );
      };
      const command = { reason: "partner_requested_cancel" };
      const cancel = (identity: BootstrapRequestIdentity) =>
        coldService().cancelPartnerBooking(
          tenantId,
          bookingId,
          command,
          identity,
          undefined,
          key,
        );
      const traces = () =>
        db.query<{ trace_id: string }>(
          "SELECT trace_id FROM ops.phase1_dispatch_trace_logs WHERE order_id = $1 AND event_type = 'order.cancelled'",
          [orderId],
        );

      try {
        await repo.persistChanges({
          orders: [
            buildOrderFixture({
              orderId,
              bookingId,
              tenantId,
              orderSource: "portal",
              serviceBucket: "business_dispatch",
              dispatchSemantics: "reservation",
              businessDispatchSubtype: "travel_agency_transfer",
              partnerId: owner.partnerId,
              partnerProgramId: owner.partnerProgramId,
              partnerEntrySlug: owner.partnerEntrySlug,
              passenger: {
                name: "SIM passenger",
                phone: "0900000000",
                passengerId,
              },
              cancelableUntil: new Date(Date.now() + 3_600_000).toISOString(),
            }),
          ],
        });
        const original = await repo.findOrderById(orderId);
        expect(original).toMatchObject({
          bookingId,
          passenger: { passengerId },
          status: "ready_for_dispatch",
        });

        const otherPassenger = randomUUID();
        await expect(
          cancel({
            ...owner,
            actorId: otherPassenger,
            drtsPassengerId: otherPassenger,
          }),
        ).rejects.toMatchObject({
          status: 403,
          code: "PARTNER_SCOPE_MISMATCH",
        });
        expect(await repo.findOrderById(orderId)).toEqual(original);
        expect(await idem.findByKey(scope, key)).toBeNull();
        expect((await traces()).rows).toHaveLength(0);

        const response = await cancel(owner);
        expect(response).toMatchObject({
          bookingId,
          orderId,
          status: "cancelled",
        });
        const committed = await repo.findOrderById(orderId);
        expect(committed).toMatchObject({
          status: "cancelled",
          cancelReason: command.reason,
          passenger: { passengerId },
        });
        expect(await idem.findByKey(scope, key)).toMatchObject({
          status: "completed",
          actorId: passengerId,
          tenantId,
        });
        const committedTraces = await traces();
        expect(committedTraces.rows).toHaveLength(1);

        expect(await cancel(owner)).toEqual(response);
        expect(await repo.findOrderById(orderId)).toEqual(committed);
        expect((await traces()).rows).toEqual(committedTraces.rows);
        expect(
          await coldService().resolvePersistedTenantBooking(
            tenantId,
            bookingId,
            owner,
          ),
        ).toMatchObject({ bookingId, orderId, status: "cancelled" });
      } finally {
        try {
          await idem.delete(scope, key);
          await db.query(
            "DELETE FROM ops.phase1_dispatch_trace_logs WHERE order_id = $1",
            [orderId],
          );
          await db.query(
            "DELETE FROM ops.phase1_owned_orders WHERE order_id = $1",
            [orderId],
          );
        } finally {
          await taskEvents.onModuleDestroy();
          await db.onModuleDestroy();
        }
      }
    },
  );
});
