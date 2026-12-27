import { randomUUID } from "node:crypto";
import {
  PASSENGER_FEE_DISCLOSURE_VERSION,
  type IdentityContext,
} from "@drts/contracts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  PaymentPostgresHarness,
  hostedPaymentEnabled,
} from "../pax-qa-20261009/payment-postgres-harness";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../../apps/api/src/common/idempotency";
import { EventEmitter2 } from "../../../apps/api/node_modules/eventemitter2";
import { BillingSettlementRepository } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { OWNED_MOBILITY_TRIP_COMPLETED_EVENT } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-events";
import type { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { OwnedMobilityController } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.controller";
import { TenantPartnerController } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.controller";
import { TenantPartnerService } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.service";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { PassengerFareRepository } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.repository";
import { TenantPartnerRepository } from "../../../apps/api/src/modules/tenant-partner/tenant-partner.repository";
import { domainFixture } from "./domain-fixture";

// Uses the hosted disposable DB/migration harness. Auth is separately covered
// by the canonical issuer/guard suite. These cases exercise real storage.
describe.skipIf(!hostedPaymentEnabled)(
  "Referral R6 native quote/order atomicity",
  () => {
    const h = new PaymentPostgresHarness();
    beforeAll(() => h.open(), 240000);
    beforeEach(() => h.reset(), 30000);
    afterEach(() => vi.restoreAllMocks());
    afterAll(() => h.close(), 30000);

    async function nativeFixture() {
      const f = await domainFixture();
      const database = h.peerDatabase();
      const repo = new OwnedMobilityRepository(database);
      Reflect.set(f.service, "ownedMobilityRepository", repo);
      Reflect.set(
        f.service,
        "referralFareRepository",
        new PassengerFareRepository(database),
      );
      return { ...f, database, repo };
    }

    async function actor() {
      const f = await nativeFixture();
      // The route's real FK must reference the same entry used by the normal
      // handoff/consent fixture. A memory-only entry cannot satisfy native SQL.
      await new TenantPartnerRepository(f.database).persistChanges({
        partnerEntries: [f.entry],
      });
      return { ...f, who: await f.identity() };
    }

    async function counts(quoteId: string) {
      return (
        await h.pool!.query(
          `SELECT q.consumed_by_order_id, q.consumed_at,
      (SELECT count(*)::int FROM ops.phase1_owned_orders o WHERE o.order_id=q.consumed_by_order_id) AS orders,
      (SELECT count(*)::int FROM mobility.phase1_order_partner_notification_routes r WHERE r.order_id=q.consumed_by_order_id) AS routes
      FROM ops.phase1_referral_fare_quote_snapshots q WHERE q.quote_id=$1`,
          [quoteId],
        )
      ).rows[0];
    }

    async function completeRide(
      service: OwnedMobilityService,
      orderId: string,
      at: (seconds: number) => string,
    ) {
      const mobility = new OwnedMobilityController(
        service,
        service.getIdempotencyService(),
      );
      const advanceTo = (seconds: number) => {
        vi.setSystemTime(at(seconds));
        return new Date().toISOString();
      };
      // Dispatch after the reservation lead time, then drive the 900 s route.
      advanceTo(122);
      const job = await mobility.dispatchOrder(
        orderId,
        { mode: "auto" },
        undefined,
        randomUUID(),
      );
      const {
        data: { taskId },
      } = await mobility.assignDispatch(
        {
          dispatchJobId: job.data.dispatchJobId,
          vehicleId: "vehicle-referral-001",
          driverId: "driver-referral-001",
        },
        undefined,
        randomUUID(),
      );
      await service.acceptDriverTask(taskId, { acceptedAt: advanceTo(123) });
      await service.departDriverTask(taskId, { departedAt: advanceTo(124) });
      await service.arrivedPickup(taskId, { arrivedAt: advanceTo(304) });
      await service.startDriverTask(taskId, { startedAt: advanceTo(324) });
      const completedAt = advanceTo(1224);
      await service.completeDriverTask(taskId, {
        completedAt,
        actualDistanceKm: 8.4,
        actualDurationSec: 900,
        fare: { currency: "NTD", amountMinor: 28000 },
        actualFareBreakdown: {
          startMinor: 8500,
          distanceMinor: 18000,
          delayMinor: 1500,
          nightMinor: 0,
        },
        proof: { photos: ["cmVmZXJyYWwtcHJvb2Y="] },
      });
      return completedAt;
    }

    it("uses the published program on the first quote, statement and CSV and retains the completed rate", async () => {
      const f = await nativeFixture();
      const { service, entry } = f;
      const slug = entry.entrySlug;
      const writer = new TenantPartnerRepository(h.database);
      const prior = {
        ...entry,
        programId: "previous-program",
        entryPath: "/embed/previous",
      };
      await writer.persistChanges({ partnerEntries: [prior] });
      Reflect.set(f.partner, "tenantPartnerRepository", writer);
      const idempotency = new IdempotencyService(
        new IdempotencyRepository(f.database),
      );
      Reflect.set(service, "idempotencyService", idempotency);

      // Each first request gets a separate pre-publication cache and PG pool.
      // Identity links and consent use the shared synthetic fixture.
      const peers = [f.partner];
      function peer(db = h.peerDatabase()) {
        const partner = new TenantPartnerService(
          f.audit,
          new TenantPartnerRepository(db),
          undefined,
          undefined,
          undefined,
          f.links,
          f.handoffs,
        );
        peers.push(partner);
        const billing = new BillingSettlementService(
          f.audit,
          new BillingSettlementRepository(db),
        );
        const portal = new TenantPartnerController(
          partner,
          billing,
          service,
          undefined!,
          idempotency,
        );
        return { partner, billing, portal };
      }
      const passenger = peer(f.database);
      const events = new EventEmitter2();
      events.on(OWNED_MOBILITY_TRIP_COMPLETED_EVENT, (event) =>
        passenger.billing.handleOwnedMobilityTripCompleted(event),
      );
      Reflect.set(service, "eventEmitter", events);
      Reflect.set(service, "tenantPartnerService", passenger.partner);
      const reader = peer();
      const exporter = peer();
      const start = Date.now();
      const at = (seconds: number) =>
        new Date(start + seconds * 1000).toISOString();
      const publishRate = (value: number, seconds: number) =>
        f.partner.upsertReferralRevenueShareRule({
          partnerEntrySlug: slug,
          rateType: "percent",
          value,
          effectiveFrom: at(seconds),
        });

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(start);
        await publishRate(15, -86400);
        for (const instance of peers) {
          await instance.onModuleInit();
          expect(instance.getPartnerEntry(slug).programId).toBe(
            prior.programId,
          );
        }
        expect(
          (await reader.billing.resolveReferralRevenueShareRule(slug, at(0)))
            ?.value,
        ).toBe(15);
        await f.partner.updatePlatformPartnerEntry(slug, {
          programId: entry.programId,
          entryPath: "/embed/current",
        });
        await publishRate(20, 0);
        const who = await f.identity();
        const quote = await service.quoteReferralPassengerFare(f.route, who);
        expect(
          await f.repo.findReferralFareQuoteSnapshotById(quote.quoteId),
        ).toMatchObject({
          entrySlug: slug,
          partnerProgramId: entry.programId,
        });
        await service.acknowledgeReferralFees(
          {
            disclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
            acknowledged: true,
          },
          who,
        );
        const { orderId } = await service.createReferralPassengerBooking(
          {
            ...f.route,
            quoteId: quote.quoteId,
            feeDisclosureVersion: PASSENGER_FEE_DISCLOSURE_VERSION,
            feeConfirmed: true,
            passengerName: "Unit passenger",
            passengerPhone: "0912345678",
            idempotencyKey: randomUUID(),
          },
          who,
        );

        const completedAt = await completeRide(service, orderId, at);
        const order = await f.repo.findOrderById(orderId);
        expect(order).toMatchObject({
          status: "completed",
          partnerProgramId: entry.programId,
          referralPassengerLifecycle: { quote: { quoteId: quote.quoteId } },
        });

        const identity: IdentityContext = {
          actorType: "partner_api_key",
          actorId: entry.partnerId,
          realm: "partner",
          authMode: "partner_api_key",
          roleFamilies: ["partner"],
          roles: ["partner"],
          scopes: ["billing:read"],
          tenantId: entry.tenantId,
          partnerId: entry.partnerId,
          partnerProgramId: entry.programId,
          partnerEntrySlug: slug,
          supportedExecutionModes: ["discussion_planning"],
        };
        const period = completedAt.slice(0, 7);
        const statement = async () =>
          (await reader.portal.getPartnerReferralStatement(identity, period))
            .data;
        const download = async () => {
          const file =
            await exporter.portal.getPartnerReferralStatementArtifact(
              identity,
              period,
            );
          const chunks: Buffer[] = [];
          for await (const chunk of file.getStream())
            chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks);
        };
        const detail = await statement();
        expect(detail.lines).toMatchObject([
          {
            tripId: orderId,
            rateValue: 20,
            fare: { amountMinor: 28000 },
            shareAmount: { amountMinor: 5600 },
          },
        ]);
        const csv = await download();
        const text = csv.toString("utf8");
        expect(text).toContain(orderId);
        expect(text).toContain(detail.artifactRef.manifestHash);
        expect(text).toContain('"percent","20"');
        expect(text).toContain("56.00");

        const empty = await reader.portal.getPartnerReferralStatement(
          identity,
          "2021-02",
        );
        expect(empty.data).toMatchObject({
          lines: [],
          totals: {
            tripCount: 0,
            gmv: { amountMinor: 0 },
            shareTotal: { amountMinor: 0 },
          },
        });

        vi.setSystemTime(at(1225));
        await publishRate(25, 1225);
        expect(
          (await reader.billing.resolveReferralRevenueShareRule(slug, at(1225)))
            ?.value,
        ).toBe(25);
        expect((await statement()).lines).toEqual(detail.lines);
        expect(await download()).toEqual(csv);
        expect(await f.repo.findOrderById(orderId)).toEqual(order);
      } finally {
        vi.useRealTimers();
        await service.onModuleDestroy();
        for (const instance of peers) instance.onModuleDestroy();
      }
    });

    it("migrates the owned quote and commits one real order/notification route, with a durable expired-quote replay", async () => {
      const f = await actor(),
        command = await f.command(f.who);
      const first = await f.service.createReferralPassengerBooking(
        command,
        f.who,
      );
      expect(await counts(command.quoteId)).toMatchObject({
        consumed_by_order_id: first.orderId,
        orders: 1,
        routes: 1,
      });
      await h.pool!.query(
        `UPDATE ops.phase1_referral_fare_quote_snapshots SET expires_at=clock_timestamp()-interval '1 second', created_at=clock_timestamp()-interval '1 hour',
      record=jsonb_set(record,'{expiresAt}',to_jsonb((clock_timestamp()-interval '1 second')::text)) WHERE quote_id=$1`,
        [command.quoteId],
      );
      expect(
        await f.service.createReferralPassengerBooking(command, f.who),
      ).toMatchObject({ orderId: first.orderId, replayed: true });
    });
    it("independent API instances racing one quote/key return the same durable UUID", async () => {
      const f = await actor(),
        command = await f.command(f.who);
      // Separate service/cache/repository/pool, same real entry/link/consent rail.
      const peer = await domainFixture();
      Reflect.set(peer.service, "tenantPartnerService", f.partner);
      Reflect.set(peer.service, "partnerUserIdentityLinkRepository", f.links);
      Reflect.set(
        peer.service,
        "ownedMobilityRepository",
        new OwnedMobilityRepository(h.peerDatabase()),
      );
      const outcomes = await Promise.allSettled([
        f.service.createReferralPassengerBooking(command, f.who),
        peer.service.createReferralPassengerBooking(command, f.who),
      ]);
      const successes = outcomes.filter(
        (
          r,
        ): r is PromiseFulfilledResult<
          Awaited<ReturnType<typeof f.service.createReferralPassengerBooking>>
        > => r.status === "fulfilled",
      );
      expect(successes).toHaveLength(2);
      expect(new Set(successes.map((r) => r.value.orderId)).size).toBe(1);
      expect(await counts(command.quoteId)).toMatchObject({
        orders: 1,
        routes: 1,
      });
    });
    it.each(["same-key-different-quotes", "different-keys-same-quote"])(
      "native arbitration rejects the changed contender without orphan order/route/trace: %s",
      async (mode) => {
        const f = await actor(),
          firstCommand = await f.command(f.who);
        const secondCommand =
          mode === "same-key-different-quotes"
            ? {
                ...(await f.command(f.who)),
                idempotencyKey: firstCommand.idempotencyKey,
              }
            : {
                ...firstCommand,
                idempotencyKey: firstCommand.idempotencyKey + "-other",
              };
        const peer = await domainFixture();
        Reflect.set(peer.service, "tenantPartnerService", f.partner);
        Reflect.set(peer.service, "partnerUserIdentityLinkRepository", f.links);
        Reflect.set(
          peer.service,
          "ownedMobilityRepository",
          new OwnedMobilityRepository(h.peerDatabase()),
        );
        const results = await Promise.allSettled([
          f.service.createReferralPassengerBooking(firstCommand, f.who),
          peer.service.createReferralPassengerBooking(secondCommand, f.who),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const denied = results.find(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        )!;
        expect(denied.reason).toMatchObject({
          code:
            mode === "same-key-different-quotes"
              ? "IDEMPOTENCY_KEY_REUSED"
              : "FARE_QUOTE_ALREADY_CONSUMED",
        });
        const actual = await h.pool!.query(
          `SELECT
      (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE record->'passenger'->>'passengerId'=$1) AS orders,
      (SELECT count(*)::int FROM mobility.phase1_order_partner_notification_routes WHERE drts_passenger_id=$1) AS routes,
      (SELECT count(*)::int FROM ops.phase1_dispatch_trace_logs t WHERE NOT EXISTS(SELECT 1 FROM ops.phase1_owned_orders o WHERE o.order_id=t.order_id)) AS orphan_traces,
      (SELECT count(*)::int FROM ops.phase1_referral_fare_quote_snapshots WHERE drts_passenger_id=$1 AND consumed_by_order_id IS NOT NULL) AS consumed`,
          [f.who.drtsPassengerId],
        );
        expect(actual.rows[0]).toEqual({
          orders: 1,
          routes: 1,
          orphan_traces: 0,
          consumed: 1,
        });
      },
    );
    it("rolls back a real quote claim and order when route persistence fails before COMMIT", async () => {
      const f = await actor(),
        command = await f.command(f.who);
      vi.spyOn(f.repo, "writeOrderPartnerNotificationRoute").mockRejectedValue(
        new Error("controlled route storage transport failure"),
      );
      await expect(
        f.service.createReferralPassengerBooking(command, f.who),
      ).rejects.toThrow("controlled route storage transport failure");
      expect(await counts(command.quoteId)).toMatchObject({
        consumed_by_order_id: null,
        consumed_at: null,
        orders: 0,
        routes: 0,
      });
      expect(
        (
          await h.pool!.query(
            "SELECT count(*)::int AS n FROM ops.phase1_owned_orders WHERE record->'referralPassengerLifecycle'->'bookingIntent'->>'quoteId'=$1",
            [command.quoteId],
          )
        ).rows[0].n,
      ).toBe(0);
      expect(f.service.listOrders()).toHaveLength(0);
    });
    it("recovers a lost native COMMIT response only after native order/quote/route readback", async () => {
      const f = await actor(),
        command = await f.command(f.who);
      const connect = f.database.connect.bind(f.database);
      vi.spyOn(f.database, "connect").mockImplementation(async () => {
        const client = await connect(),
          query = client.query.bind(client);
        let lose = true;
        client.query = (async (...args: any[]) => {
          const value = await (query as any)(...args);
          if (lose && args[0] === "COMMIT") {
            lose = false;
            throw new Error("controlled native COMMIT ACK loss");
          }
          return value;
        }) as typeof client.query;
        return client;
      });
      const first = await f.service.createReferralPassengerBooking(
        command,
        f.who,
      );
      expect(first.replayed).toBe(true);
      expect(await counts(command.quoteId)).toMatchObject({
        consumed_by_order_id: first.orderId,
        orders: 1,
        routes: 1,
      });
    });
  },
);
