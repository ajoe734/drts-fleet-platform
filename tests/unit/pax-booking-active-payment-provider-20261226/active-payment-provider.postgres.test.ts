import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { DriverTaskRecord, PassengerPaymentMethod } from "@drts/contracts";
import type { INestApplication } from "../../../apps/api/node_modules/@nestjs/common";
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
import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { PassengerJwtService } from "../../../apps/api/src/common/auth/passenger-jwt.service";
import { DatabaseService } from "../../../apps/api/src/common/db/database.service";
import { SnakeCaseExceptionFilter } from "../../../apps/api/src/common/snake-case.exception-filter";
import { SnakeCaseInterceptor } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import { MultiTaxiRepository } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.repository";
import { MultiTaxiService } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import type { OwnedMobilityMultiTaxiTripCompletedEvent } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-events";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { PassengerAccountRepository } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.repository";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PassengerBookingRepository } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.repository";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";
import { PassengerFareRepository } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.repository";
import { PassengerFareService } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.service";
import profile from "../../../apps/api/src/modules/passenger-app/review-demo/simulation-profile.json";
import { paymentCapturePolicyFromEnv } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.config";
import { PaymentChargeRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.repository";
import { PaymentChargeService } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import { PaymentMethodController } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.controller";
import { PaymentMethodRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.repository";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import type { PaymentProviderPort } from "../../../apps/api/src/modules/passenger-app/payment/payment-provider.port";
import { PaymentRefundRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.repository";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import {
  paymentRuntimeFromEnv,
  type PaymentRuntime,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";
import { PassengerPushDevicesRepository } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.repository";
import { PassengerPushDevicesService } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.service";
import { ServiceAreaRepository } from "../../../apps/api/src/modules/service-area/service-area.repository";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { PassengerPaymentClient } from "../../../packages/passenger-client/src/payment/client";
import {
  accountSigningFixture,
  platformIdentity,
} from "../pax-qa-20261009/payment-postgres-harness";

const requireApi = createRequire(
  path.resolve(process.cwd(), "apps/api/package.json"),
);
requireApi("reflect-metadata");
const { Pool } = requireApi("pg") as typeof import("pg");
const { Module } = requireApi(
  "@nestjs/common",
) as typeof import("../../../apps/api/node_modules/@nestjs/common");
const { NestFactory, Reflector } = requireApi(
  "@nestjs/core",
) as typeof import("../../../apps/api/node_modules/@nestjs/core");

const pgUrl =
  process.env.PASSENGER_APP_TEST_DATABASE_URL || process.env.DATABASE_URL;
const runPg = Boolean(pgUrl) || process.env.GITHUB_ACTIONS === "true";

const nativeFetch = globalThis.fetch;

function keyRingJson(): string {
  return JSON.stringify({
    activeKeyId: "isolated",
    keys: { isolated: randomBytes(32).toString("base64") },
  });
}

function makeEnvBases(ring: string) {
  const policyEnv: NodeJS.ProcessEnv = {
    DRTS_ENV: "development",
    NODE_ENV: "production",
    PAX_PAYMENT_CAPTURE_ENABLED: "true",
    PAX_PAYMENT_CAPTURE_POLICY: JSON.stringify({
      retryDelaysMs: [60000],
      retryDefinitiveDeclines: false,
      unknownReadbackDelaysMs: [1000, 3000],
    }),
  };
  const sim: NodeJS.ProcessEnv = {
    ...policyEnv,
    PAX_REVIEW_DEMO_ENABLED: "true",
    PSP_PROVIDER: "fake",
    PSP_SANDBOX: "true",
    PSP_MERCHANT_ID: "qa-only",
    PSP_API_KEY: "qa-only",
    PSP_TOKEN_ENCRYPTION_KEY_NAME: ring,
  };
  const stage: NodeJS.ProcessEnv = {
    ...policyEnv,
    PAX_REVIEW_DEMO_ENABLED: "false",
    PSP_PROVIDER: "ecpay",
    PSP_SANDBOX: "true",
    PSP_MERCHANT_ID: "qa-only",
    PSP_HASH_KEY: randomBytes(8).toString("hex"),
    PSP_HASH_IV: randomBytes(8).toString("hex"),
    PSP_TOKEN_ENCRYPTION_KEY_NAME: ring,
  };
  return { sim, stage };
}

function fakeCredential(label: string): string {
  const safeLabel = label
    .replace(/[0-9]/g, (d) => String.fromCharCode(97 + Number(d)))
    .replace(/[^A-Za-z_-]/g, "_");
  const suffix = randomUUID()
    .replaceAll("-", "")
    .replace(/[0-9]/g, (d) => String.fromCharCode(97 + Number(d)));
  return `synthetic_credential_${safeLabel}_${suffix}`;
}

function ecpayCredential(label: string): string {
  return `ecpay_synthetic_${label}_${randomUUID().replaceAll("-", "")}`;
}

function makeSyntheticEcpayRuntime(
  stageRuntime: PaymentRuntime,
): PaymentRuntime {
  const unbind = vi.fn(async () => true);
  let seq = 0;
  const provider: PaymentProviderPort = {
    name: "ecpay",
    available: true,
    sandbox: true,
    capturePassengerContext: true,
    bind: vi.fn(async (credential: string, idempotencyKey: string) => {
      seq += 1;
      const last4 = String(2200 + (seq % 700)).padStart(4, "0");
      return {
        status: "completed" as const,
        card: {
          token: `ecpay_synthetic_${credential}_${idempotencyKey}`,
          last4,
          cardType: "VISA",
          expiryMonth: "12",
          expiryYear: "2099",
        },
      };
    }),
    unbind,
    createBindingSession: vi.fn(async () => ({
      provider: "ecpay" as const,
      merchantToken: "SYNTHETIC_TEST_ONLY",
      tokenExpireDate: "2099/01/01 12:00:00",
      sandbox: true,
      serverType: "Stage" as const,
      sdkScriptUrl:
        (stageRuntime.provider as { sdkScriptUrl?: string }).sdkScriptUrl ??
        "https://ecpg-stage.ecpay.com.tw/Scripts/sdk-1.0.0.js",
      approvedActionOrigins: (
        stageRuntime.provider as { approvedActionOrigins?: readonly string[] }
      ).approvedActionOrigins ?? ["https://ecpg-stage.ecpay.com.tw"],
    })),
    capture: vi.fn(async (command) => ({
      status: "completed" as const,
      providerRef: `ecpay_synthetic_cap_${command.idempotencyKey}`,
    })),
    readCapture: vi.fn(async () => ({ status: "unknown" as const })),
    refund: vi.fn(async (command) => ({
      status: "completed" as const,
      providerRef: `ecpay_synthetic_ref_${command.idempotencyKey}`,
    })),
    readRefund: vi.fn(async () => ({ status: "unknown" as const })),
  };
  return { ...stageRuntime, provider };
}

describe.runIf(runPg)(
  "F03 active payment provider switching (formal PostgreSQL)",
  () => {
    let pool!: InstanceType<typeof Pool>;
    let database!: DatabaseService;
    let peerDatabase!: DatabaseService;
    let charges!: PaymentChargeRepository;
    let taxi!: MultiTaxiRepository;
    let owned!: OwnedMobilityRepository;
    let accountStore!: PassengerAccountRepository;
    let accounts!: PassengerAccountService;
    let fareRepo!: PassengerFareRepository;
    let fares!: PassengerFareService;
    let externalRequests = 0;
    const activeApps: INestApplication[] = [];

    const denyOutbound = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.startsWith("http://127.0.0.1:")) {
        return nativeFetch(input, init);
      }
      externalRequests += 1;
      throw new Error(`Outbound network call blocked in F03 test: ${url}`);
    };

    beforeAll(async () => {
      if (!pgUrl) {
        throw new Error(
          "F03 PostgreSQL regression requires PASSENGER_APP_TEST_DATABASE_URL or DATABASE_URL.",
        );
      }
      pool = new Pool({
        connectionString: pgUrl,
        max: 8,
        connectionTimeoutMillis: 10000,
      });

      const files = (await readdir("infra/migrations"))
        .filter((name) => /^V[0-9A-Z]+__.+\.sql$/.test(name))
        .sort();
      const checksums = new Map<string, string>();
      for (const file of files) {
        checksums.set(
          file,
          createHash("sha256")
            .update(await readFile(`infra/migrations/${file}`))
            .digest("hex"),
        );
      }
      const distinct = new Set(checksums.values());
      const applied = await pool.query<{
        version: string;
        file_name: string;
        checksum: string;
      }>(
        "SELECT version, file_name, checksum FROM admin.schema_migrations ORDER BY version",
      );
      expect(applied.rows.length).toBe(distinct.size);
      for (const row of applied.rows) {
        expect(checksums.get(row.file_name)).toBe(row.checksum);
        expect(row.version).toBe(row.file_name.split("__")[0]);
      }

      const previous = process.env.DATABASE_URL;
      try {
        process.env.DATABASE_URL = pgUrl;
        database = new DatabaseService();
        peerDatabase = new DatabaseService();
      } finally {
        if (previous === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = previous;
      }

      charges = new PaymentChargeRepository(database);
      taxi = new MultiTaxiRepository(database);
      owned = new OwnedMobilityRepository(database, taxi);
      accountStore = new PassengerAccountRepository(database);
      accounts = new PassengerAccountService(
        accountStore,
        new PassengerJwtService(),
      );

      if (!(await taxi.loadState()).authorizations.length) {
        const now = new Date().toISOString();
        await taxi.persistAuthorization({
          authorizationId: randomUUID(),
          operatorId: "qa-f03-operator",
          authorityCode: "QA-F03",
          businessPlanVersion: "qa-f03-active-provider",
          status: "approved",
          serviceAreaCodes: ["TPE"],
          activeFareVersionId: "taipei-20230401",
          effectiveFrom: "2023-04-01T00:00:00.000Z",
          effectiveUntil: null,
          createdAt: now,
          updatedAt: now,
        });
      }

      const areaRepo = new ServiceAreaRepository(database);
      const seedView = new ServiceAreaService(areaRepo);
      await seedView.onModuleInit();
      for (const area of seedView.listServiceAreas()) {
        await areaRepo.persistServiceArea(area);
      }
      for (const policy of seedView.listStopPolicies()) {
        await areaRepo.persistStopPolicy(policy);
      }
      const areas = new ServiceAreaService(areaRepo);
      await areas.onModuleInit();
      const geo = {
        route: vi.fn(async () => ({
          provider: "qa-f03-geo",
          distanceMeters: 1251,
          durationSeconds: 60,
          encodedPolyline: "qa-f03-polyline",
          generatedAt: new Date().toISOString(),
        })),
      };
      fareRepo = new PassengerFareRepository(database);
      fares = new PassengerFareService(
        fareRepo,
        accounts,
        geo as unknown as GeoService,
        areas,
      );
    }, 60000);

    beforeEach(() => {
      accountSigningFixture();
      vi.stubEnv("REQUIRE_SMS_VERIFICATION", "false");
      vi.stubEnv("SCHEDULED_BOOKING_MIN_LEAD_TIME_MINUTES", "15");
      vi.stubEnv("MULTI_TAXI_DEFAULT_AUTHORIZATION_ID", "");
      externalRequests = 0;
      vi.stubGlobal("fetch", denyOutbound);
    });

    afterEach(async () => {
      while (activeApps.length > 0) {
        await activeApps.pop()?.close();
      }
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    afterAll(async () => {
      await peerDatabase?.onModuleDestroy();
      await database?.onModuleDestroy();
      await pool?.end();
    }, 30000);

    async function createAccount(verifiedPhone?: string) {
      const subject = `qa-f03-${randomUUID()}@example.invalid`;
      const account = await accounts.findOrCreateByIdentity(
        "email",
        subject,
        verifiedPhone ? { verifiedPhone } : {},
      );
      const session = await accounts.issueSession(
        account.drtsPassengerId,
        "QA F03 UA",
        { provider: "email", subject },
      );
      const identity = await accounts.authenticateAccessToken(
        session.accessToken,
      );
      if (!identity) {
        throw new Error("Failed to authenticate synthetic F03 account.");
      }
      await accounts.updateMe(identity, {
        displayName: "F03 Synthetic Passenger",
        contactPhone: "0900000000",
        contactConsent: true,
        termsVersion: "qa-terms",
        privacyVersion: "qa-privacy",
        feeAcknowledgementVersion: "qa-fees",
      });
      return {
        owner: account.drtsPassengerId,
        identity,
        accessToken: session.accessToken,
      };
    }

    async function buildStack(
      env: NodeJS.ProcessEnv,
      runtime: PaymentRuntime,
      db: DatabaseService = database,
    ) {
      for (const key of [
        "DRTS_ENV",
        "PAX_REVIEW_DEMO_ENABLED",
        "PSP_PROVIDER",
        "PSP_SANDBOX",
      ]) {
        if (env[key] !== undefined) vi.stubEnv(key, env[key]!);
      }
      const policy = env.PAX_PAYMENT_CAPTURE_ENABLED
        ? paymentCapturePolicyFromEnv(env, runtime)
        : null;
      const audit = new AuditNotificationService();
      const localTaxi = new MultiTaxiRepository(db);
      const localOwned = new OwnedMobilityRepository(db, localTaxi);
      const ownedService = new OwnedMobilityService(
        {} as never,
        audit,
        {
          registerRecordingAttachmentListener() {},
          registerRecordingStateChangeListener() {},
        } as never,
        {} as never,
        { publishOrderCreated() {}, publishOrderUpdated() {} } as never,
        localOwned,
      );
      await ownedService.onModuleInit();
      const multiService = new MultiTaxiService(
        ownedService,
        localTaxi,
        undefined,
        audit,
      );
      await multiService.onModuleInit();
      const bookingRepo = new PassengerBookingRepository(db, runtime);
      const bookingService = new PassengerBookingService(
        bookingRepo,
        multiService,
        new PassengerFareRepository(db),
        new PassengerAccountRepository(db),
        undefined,
        new PassengerPushDevicesService(new PassengerPushDevicesRepository(db)),
        runtime,
      );
      const methodRepo = new PaymentMethodRepository(db);
      const methodService = new PaymentMethodService(methodRepo, runtime);
      const chargeRepo = new PaymentChargeRepository(db);
      const chargeService = new PaymentChargeService(
        chargeRepo,
        runtime,
        policy,
      );
      const refundRepo = new PaymentRefundRepository(db);
      const refundService = new PaymentRefundService(refundRepo, runtime);
      return {
        bookingRepo,
        bookingService,
        methodRepo,
        methodService,
        chargeService,
        refundService,
        ownedRepo: localOwned,
      };
    }

    async function mountMethodHttp(
      methodService: PaymentMethodService,
      accessToken: string,
    ) {
      Reflect.defineMetadata(
        "design:paramtypes",
        [PaymentMethodService, PassengerAccountService],
        PaymentMethodController,
      );
      @Module({
        controllers: [PaymentMethodController],
        providers: [
          { provide: PaymentMethodService, useValue: methodService },
          { provide: PassengerAccountService, useValue: accounts },
        ],
      })
      class MethodHttpModule {}
      const app = await NestFactory.create(MethodHttpModule, {
        logger: false,
        abortOnError: false,
      });
      app.setGlobalPrefix("api");
      app.useGlobalGuards(
        new BootstrapAuthGuard(
          new Reflector(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          accounts,
        ),
      );
      app.useGlobalInterceptors(new SnakeCaseInterceptor());
      app.useGlobalFilters(new SnakeCaseExceptionFilter());
      await app.listen(0, "127.0.0.1");
      activeApps.push(app);
      const origin = await app.getUrl();
      const client = new PassengerPaymentClient({
        baseUrl: origin,
        fetchFn: (url, init) =>
          denyOutbound(url, {
            ...init,
            headers: {
              ...init?.headers,
              authorization: `Bearer ${accessToken}`,
            },
          }),
      });
      return { app, client };
    }

    async function createQuoteCommand(
      identity: Awaited<ReturnType<typeof createAccount>>["identity"],
      paymentMethodId: string,
    ) {
      const scheduledAt = new Date(Date.now() + 2 * 86400000).toISOString();
      const quote = await fares.quote(identity, {
        originLat: 25.08,
        originLng: 121.55,
        destinationLat: 25.1,
        destinationLng: 121.57,
        scheduledAt,
      });
      if (quote.serviceAreaResult !== "serviceable" || !quote.fareSnapshotId) {
        throw new Error("Expected serviceable quote snapshot.");
      }
      return {
        origin: { lat: 25.08, lng: 121.55, address: "F03 origin" },
        destination: { lat: 25.1, lng: 121.57, address: "F03 destination" },
        scheduledAt,
        fareSnapshotId: quote.fareSnapshotId,
        paymentMethodId,
        passengerConfirmedAt: new Date(Date.now() - 1000).toISOString(),
      };
    }

    async function completeRide(
      orderId: string,
      fareMinor: number,
    ): Promise<OwnedMobilityMultiTaxiTripCompletedEvent> {
      const state = await owned.loadState();
      const order = state.orders.find((o) => o.orderId === orderId);
      if (!order) throw new Error(`Order ${orderId} not found.`);
      const now = new Date().toISOString();
      order.status = "completed";
      const tripId = randomUUID();
      const task: DriverTaskRecord = {
        taskId: tripId,
        orderId,
        dispatchJobId: randomUUID(),
        assignmentId: randomUUID(),
        driverId: "qa-f03-driver",
        vehicleId: "qa-f03-vehicle",
        sourcePlatform: null,
        routeProvided: false,
        waypoints: [],
        status: "completed",
        acceptedAt: now,
        departedAt: now,
        arrivedPickupAt: now,
        startedAt: now,
        completedAt: now,
        actualDistanceKm: 2,
        actualDurationSec: 600,
        fare: { amountMinor: fareMinor, currency: "TWD" },
        proof: null,
      };
      await owned.persistChanges({ orders: [order], driverTasks: [task] });
      return {
        runtimeProfileCode: "multi_taxi_direct",
        orderId,
        tripId,
        plateNo: "QA-0000",
        pickupAt: now,
        dropoffAt: now,
        travelDurationSeconds: 600,
        routeSummary: "synthetic",
        distanceMeters: 2000,
        fareMinor,
        tollMinor: 0,
        currency: "TWD",
        consumerServicePhone: "02-2944-0985",
        authorityComplaintPhone: "1999",
        completedAt: now,
      };
    }

    async function countOwnerRows(owner: string) {
      const [orders, tokens, histories, idem, chargeRows, billingRows] =
        await Promise.all([
          pool.query(
            "SELECT count(*)::int AS c FROM ops.phase1_owned_orders WHERE record->'passenger'->>'passengerId'=$1",
            [owner],
          ),
          pool.query(
            "SELECT count(*)::int AS c FROM ops.passenger_ride_access_tokens WHERE passenger_subject_ref=$1",
            [owner],
          ),
          pool.query(
            "SELECT count(*)::int AS c FROM passenger.booking_histories WHERE drts_passenger_id=$1",
            [owner],
          ),
          pool.query(
            "SELECT count(*)::int AS c FROM ops.idempotency_records WHERE actor_id=$1",
            [owner],
          ),
          pool.query(
            "SELECT count(*)::int AS c FROM passenger.payment_charge_records WHERE drts_passenger_id=$1",
            [owner],
          ),
          pool.query(
            `SELECT count(*)::int AS c FROM billing.multi_taxi_passenger_payments p
             JOIN passenger.booking_histories h ON h.order_id::text=p.order_id
             WHERE h.drts_passenger_id=$1`,
            [owner],
          ),
        ]);
      return {
        orders: orders.rows[0].c as number,
        tokens: tokens.rows[0].c as number,
        histories: histories.rows[0].c as number,
        idem: idem.rows[0].c as number,
        charges: chargeRows.rows[0].c as number,
        billing: billingRows.rows[0].c as number,
      };
    }

    async function bindCard(
      methodService: PaymentMethodService,
      owner: string,
      credential: string,
    ): Promise<PassengerPaymentMethod> {
      const res = await methodService.bind(owner, {
        providerToken: credential,
      });
      if (res.status !== "completed") {
        throw new Error(`Expected completed binding, got ${res.status}.`);
      }
      return res.method;
    }

    it("1) fake -> ecpay Stage switch hides old fake card, rejects stale booking/default/remove, preserves replay/receipt/history, and allows binding & booking with ECPay cards", async () => {
      const ring = keyRingJson();
      const { sim, stage } = makeEnvBases(ring);
      const simRuntime = paymentRuntimeFromEnv(sim, { fetchFn: denyOutbound });
      const stageRawRuntime = paymentRuntimeFromEnv(stage, {
        fetchFn: denyOutbound,
      });
      expect(simRuntime.provider.name).toBe("fake");
      expect(stageRawRuntime.provider.name).toBe("ecpay");

      const account = await createAccount();
      const simStack = await buildStack(sim, simRuntime);

      const f1 = await bindCard(
        simStack.methodService,
        account.owner,
        fakeCredential("review_retry_example"),
      );
      expect(f1.isDefault).toBe(true);

      const r1 = randomUUID();
      const cmd1 = await createQuoteCommand(
        account.identity,
        f1.paymentMethodId,
      );
      const o1 = (
        await simStack.bookingService.createRide(account.owner, cmd1, r1)
      ).ride.order.orderId;
      const o1Replay = (
        await simStack.bookingService.createRide(account.owner, cmd1, r1)
      ).ride.order.orderId;
      expect(o1Replay).toBe(o1);

      const ev1 = await completeRide(o1, 8500);
      await simStack.chargeService.onTripCompleted(ev1);
      const firstCharge = await charges.withOrder(o1, (s) => s.load());
      expect(firstCharge?.status).toBe("failed");

      await simStack.chargeService.processOrder(
        o1,
        new Date(Date.now() + 65000),
      );
      const captured = await charges.withOrder(o1, (s) => s.load());
      expect(captured?.status).toBe("captured");

      const refund1 = await simStack.refundService.refund(
        platformIdentity(),
        o1,
        {
          reason: "F03 isolated synthetic full refund",
        },
      );
      const refund2 = await simStack.refundService.refund(
        platformIdentity(),
        o1,
        {
          reason: "F03 isolated synthetic full refund",
        },
      );
      expect(refund1.success).toBe(true);
      expect(refund1.refundId).toBe(refund2.refundId);

      // Switch the exact same database to synthetic ECPay Stage.
      const ecpayRuntime = makeSyntheticEcpayRuntime(stageRawRuntime);
      const stageStack = await buildStack(stage, ecpayRuntime);
      const { client } = await mountMethodHttp(
        stageStack.methodService,
        account.accessToken,
      );

      // Web/Native HTTP client shape check: old fake card MUST NOT be listed or default.
      const listedViaHttp = await client.getMethods();
      expect(listedViaHttp.methods).toEqual([]);
      expect(
        (await stageStack.methodService.list(account.owner)).methods,
      ).toEqual([]);

      await expect(client.setDefault(f1.paymentMethodId)).rejects.toMatchObject(
        {
          status: 404,
          code: "not_found",
        },
      );
      await expect(
        stageStack.methodService.setDefault(account.owner, f1.paymentMethodId),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      await expect(
        stageStack.methodService.remove(account.owner, f1.paymentMethodId),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });

      const f1RowBefore = (
        await pool.query(
          "SELECT status, provider, is_default FROM passenger.psp_tokens WHERE payment_method_id=$1",
          [f1.paymentMethodId],
        )
      ).rows[0];
      expect(f1RowBefore).toEqual({
        status: "active",
        provider: "fake",
        is_default: true,
      });

      // Stale UI booking using F1 MUST fail before commit with zero new rows.
      const countsBefore = await countOwnerRows(account.owner);
      const staleCmd = await createQuoteCommand(
        account.identity,
        f1.paymentMethodId,
      );
      await expect(
        stageStack.bookingService.createRide(
          account.owner,
          staleCmd,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      expect(await countOwnerRows(account.owner)).toEqual(countsBefore);

      // Existing committed order replay and receipt display remain intact.
      const replayAfterSwitch = (
        await stageStack.bookingService.createRide(account.owner, cmd1, r1)
      ).ride.order.orderId;
      expect(replayAfterSwitch).toBe(o1);
      expect(
        await stageStack.methodService.getReceiptDisplay(
          account.owner,
          f1.paymentMethodId,
        ),
      ).toBe("測試卡 ••••0000");

      const o1ChargeAfter = await charges.withOrder(o1, (s) => s.load());
      const o1BillingAfter = (
        await pool.query(
          "SELECT status, amount_minor FROM billing.multi_taxi_passenger_payments WHERE order_id=$1",
          [o1],
        )
      ).rows[0];
      expect(o1ChargeAfter?.status).toBe("refunded");
      expect(o1ChargeAfter?.amountMinor).toBe(8500);
      expect(o1BillingAfter).toEqual({
        status: "refunded",
        amount_minor: "8500",
      });

      // Binding first ECPay card succeeds as default without rebinding F1.
      const e1 = await bindCard(
        stageStack.methodService,
        account.owner,
        ecpayCredential("e1"),
      );
      expect(e1.isDefault).toBe(true);
      const f1RowAfterBind = (
        await pool.query(
          "SELECT status, provider, is_default FROM passenger.psp_tokens WHERE payment_method_id=$1",
          [f1.paymentMethodId],
        )
      ).rows[0];
      expect(f1RowAfterBind).toEqual({
        status: "active",
        provider: "fake",
        is_default: false,
      });
      expect((await client.getMethods()).methods).toEqual([e1]);

      // Booking with E1 commits cleanly and is readable from a fresh pool.
      const e1Cmd = await createQuoteCommand(
        account.identity,
        e1.paymentMethodId,
      );
      const o2 = (
        await stageStack.bookingService.createRide(
          account.owner,
          e1Cmd,
          randomUUID(),
        )
      ).ride.order.orderId;
      const freshStack = await buildStack(stage, ecpayRuntime, peerDatabase);
      expect(
        (await freshStack.bookingService.getRide(account.owner, o2)).order
          .orderId,
      ).toBe(o2);

      // Second ECPay card is non-default until explicitly set default.
      const e2 = await bindCard(
        stageStack.methodService,
        account.owner,
        ecpayCredential("e2"),
      );
      expect(e2.isDefault).toBe(false);
      const setDefaultRes = await client.setDefault(e2.paymentMethodId);
      expect(setDefaultRes.status).toBe("completed");
      if (setDefaultRes.status === "completed") {
        expect(setDefaultRes.method.isDefault).toBe(true);
      }
      const afterFlip = (await client.getMethods()).methods;
      expect(afterFlip.map((m) => [m.paymentMethodId, m.isDefault])).toEqual([
        [e2.paymentMethodId, true],
        [e1.paymentMethodId, false],
      ]);
      expect(externalRequests).toBe(0);
    }, 30000);

    it("2) bidirectional ecpay -> fake -> ecpay -> fake with cards on both providers keeps cards isolated and preserves defaults", async () => {
      const ring = keyRingJson();
      const { sim, stage } = makeEnvBases(ring);
      const simRuntime = paymentRuntimeFromEnv(sim, { fetchFn: denyOutbound });
      const stageRaw = paymentRuntimeFromEnv(stage, { fetchFn: denyOutbound });
      const ecpayRuntime = makeSyntheticEcpayRuntime(stageRaw);
      const account = await createAccount();

      const simStack = await buildStack(sim, simRuntime);
      const f1 = await bindCard(
        simStack.methodService,
        account.owner,
        fakeCredential("bidir"),
      );

      const stageStack = await buildStack(stage, ecpayRuntime);
      const e1 = await bindCard(
        stageStack.methodService,
        account.owner,
        ecpayCredential("bidir_e1"),
      );
      const e2 = await bindCard(
        stageStack.methodService,
        account.owner,
        ecpayCredential("bidir_e2"),
      );
      await stageStack.methodService.setDefault(
        account.owner,
        e2.paymentMethodId,
      );
      expect(e1.isDefault).toBe(true);

      // Switch back to fake.
      const simAgain = await buildStack(sim, simRuntime);
      expect(
        (await simAgain.methodService.list(account.owner)).methods.map(
          (m) => m.paymentMethodId,
        ),
      ).toEqual([f1.paymentMethodId]);
      await expect(
        simAgain.methodService.setDefault(account.owner, e2.paymentMethodId),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      await expect(
        simAgain.methodService.remove(account.owner, e2.paymentMethodId),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      const e2Row = (
        await pool.query(
          "SELECT status, provider FROM passenger.psp_tokens WHERE payment_method_id=$1",
          [e2.paymentMethodId],
        )
      ).rows[0];
      expect(e2Row).toEqual({ status: "active", provider: "ecpay" });

      const countsBefore = await countOwnerRows(account.owner);
      const staleE2Cmd = await createQuoteCommand(
        account.identity,
        e2.paymentMethodId,
      );
      await expect(
        simAgain.bookingService.createRide(
          account.owner,
          staleE2Cmd,
          randomUUID(),
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      expect(await countOwnerRows(account.owner)).toEqual(countsBefore);

      // Receipt display still reads historical ECPay card while runtime is fake.
      expect(
        await simAgain.methodService.getReceiptDisplay(
          account.owner,
          e2.paymentMethodId,
        ),
      ).toBe(`VISA ••••${e2.last4}`);

      // Set F1 default and book under fake.
      const f1Default = await simAgain.methodService.setDefault(
        account.owner,
        f1.paymentMethodId,
      );
      expect(f1Default.status).toBe("completed");
      if (f1Default.status === "completed") {
        expect(f1Default.method.isDefault).toBe(true);
      }
      const f1Cmd = await createQuoteCommand(
        account.identity,
        f1.paymentMethodId,
      );
      const oFake = (
        await simAgain.bookingService.createRide(
          account.owner,
          f1Cmd,
          randomUUID(),
        )
      ).ride.order.orderId;
      expect(oFake).toBeTruthy();

      // Switch fake -> ecpay (no mutations) -> fake: F1 remains default.
      const stageRead = await buildStack(stage, ecpayRuntime);
      expect(
        (await stageRead.methodService.list(account.owner)).methods.map((m) => [
          m.paymentMethodId,
          m.isDefault,
        ]),
      ).toEqual([
        [e1.paymentMethodId, false],
        [e2.paymentMethodId, false],
      ]);
      const simFinal = await buildStack(sim, simRuntime);
      expect(
        (await simFinal.methodService.list(account.owner)).methods.map((m) => [
          m.paymentMethodId,
          m.isDefault,
        ]),
      ).toEqual([[f1.paymentMethodId, true]]);
      expect(externalRequests).toBe(0);
    }, 30000);

    it("3) enforces 5-card limit per provider, expiry rules, and fails closed when runtime is unconfigured", async () => {
      const ring = keyRingJson();
      const { sim, stage } = makeEnvBases(ring);
      const simRuntime = paymentRuntimeFromEnv(sim, { fetchFn: denyOutbound });
      const stageRaw = paymentRuntimeFromEnv(stage, { fetchFn: denyOutbound });
      const ecpayRuntime = makeSyntheticEcpayRuntime(stageRaw);
      const unconfigured = paymentRuntimeFromEnv(
        { ...stage, PSP_HASH_IV: undefined },
        { fetchFn: denyOutbound },
      );
      expect(unconfigured.provider.available).toBe(false);

      const account = await createAccount();
      const simStack = await buildStack(sim, simRuntime);

      const fakeCards: PassengerPaymentMethod[] = [];
      for (let i = 0; i < 5; i++) {
        fakeCards.push(
          await bindCard(
            simStack.methodService,
            account.owner,
            fakeCredential(`limit_${i}`),
          ),
        );
      }
      expect(fakeCards[0]!.isDefault).toBe(true);
      await expect(
        bindCard(
          simStack.methodService,
          account.owner,
          fakeCredential("limit_sixth"),
        ),
      ).rejects.toMatchObject({ status: 409, code: "card_limit_exceeded" });

      // Switching to ECPay allows binding 5 ECPay cards independently.
      const stageStack = await buildStack(stage, ecpayRuntime);
      expect(
        (await stageStack.methodService.list(account.owner)).methods,
      ).toEqual([]);
      const session = await stageStack.methodService.createBindingSession(
        account.owner,
        { email: "f03@example.invalid" },
      );
      expect(session.provider).toBe("ecpay");

      const ecpayCards: PassengerPaymentMethod[] = [];
      for (let i = 0; i < 5; i++) {
        ecpayCards.push(
          await bindCard(
            stageStack.methodService,
            account.owner,
            ecpayCredential(`limit_${i}`),
          ),
        );
      }
      expect(ecpayCards[0]!.isDefault).toBe(true);
      expect(ecpayCards.slice(1).every((c) => !c.isDefault)).toBe(true);
      await expect(
        bindCard(
          stageStack.methodService,
          account.owner,
          ecpayCredential("limit_sixth"),
        ),
      ).rejects.toMatchObject({ status: 409, code: "card_limit_exceeded" });
      await expect(
        stageStack.methodService.createBindingSession(account.owner, {
          email: "f03@example.invalid",
        }),
      ).rejects.toMatchObject({ status: 409, code: "card_limit_exceeded" });

      // All 5 fake cards remain active and untouched.
      const fakeRows = await pool.query(
        "SELECT count(*)::int AS c FROM passenger.psp_tokens WHERE drts_passenger_id=$1 AND provider='fake' AND status='active'",
        [account.owner],
      );
      expect(fakeRows.rows[0].c).toBe(5);

      // Expired ECPay card cannot be set default or booked, but can be removed.
      const expired = ecpayCards[4]!;
      await pool.query(
        "UPDATE passenger.psp_tokens SET expiry_year='2020', expiry_month='01' WHERE payment_method_id=$1",
        [expired.paymentMethodId],
      );
      await expect(
        stageStack.methodService.setDefault(
          account.owner,
          expired.paymentMethodId,
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      const countsBefore = await countOwnerRows(account.owner);
      await expect(
        stageStack.bookingService.createRide(
          account.owner,
          await createQuoteCommand(account.identity, expired.paymentMethodId),
          randomUUID(),
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      expect(await countOwnerRows(account.owner)).toEqual(countsBefore);
      expect(
        await stageStack.methodService.remove(
          account.owner,
          expired.paymentMethodId,
        ),
      ).toEqual({ success: true });

      // Create one successful ride so we can check replay under unconfigured runtime.
      const validEcpay = ecpayCards[0]!;
      const validCmd = await createQuoteCommand(
        account.identity,
        validEcpay.paymentMethodId,
      );
      const validKey = randomUUID();
      const validOrder = (
        await stageStack.bookingService.createRide(
          account.owner,
          validCmd,
          validKey,
        )
      ).ride.order.orderId;

      // Unconfigured runtime fails closed while keeping replay and receipt reads.
      const disabledStack = await buildStack(
        {
          ...stage,
          PSP_HASH_IV: undefined,
          PAX_PAYMENT_CAPTURE_ENABLED: "false",
        },
        unconfigured,
      );
      expect(
        (await disabledStack.methodService.list(account.owner)).methods,
      ).toEqual([]);
      await expect(
        disabledStack.methodService.setDefault(
          account.owner,
          validEcpay.paymentMethodId,
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      const countsDisabled = await countOwnerRows(account.owner);
      await expect(
        disabledStack.bookingService.createRide(
          account.owner,
          await createQuoteCommand(
            account.identity,
            validEcpay.paymentMethodId,
          ),
          randomUUID(),
        ),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
      expect(await countOwnerRows(account.owner)).toEqual(countsDisabled);
      expect(
        (
          await disabledStack.bookingService.createRide(
            account.owner,
            validCmd,
            validKey,
          )
        ).ride.order.orderId,
      ).toBe(validOrder);
      expect(
        await disabledStack.methodService.getReceiptDisplay(
          account.owner,
          validEcpay.paymentMethodId,
        ),
      ).toBe(`VISA ••••${validEcpay.last4}`);
      expect(externalRequests).toBe(0);
    }, 30000);

    it.each(["before", "after"])(
      "drains the original fake profile when a pre-switch trip completes %s the Stage switch",
      async (when) => {
        const { sim, stage } = makeEnvBases(keyRingJson());
        Object.assign(sim, profile.payment, {
          PSP_TOKEN_ENCRYPTION_KEY_NAME: JSON.stringify(
            profile.payment.PSP_TOKEN_ENCRYPTION_KEY_NAME,
          ),
        });
        stage.PAX_REVIEW_DEMO_ENABLED = "true";
        const original = await buildStack(sim, paymentRuntimeFromEnv(sim));
        const account = await createAccount();
        const fake = await bindCard(
          original.methodService,
          account.owner,
          fakeCredential("review_retry_switch"),
        );
        const orderId = (
          await original.bookingService.createRide(
            account.owner,
            await createQuoteCommand(account.identity, fake.paymentMethodId),
            randomUUID(),
          )
        ).ride.order.orderId;
        const event = await completeRide(orderId, 8500);
        if (when === "before")
          await original.chargeService.onTripCompleted(event);
        const runtime = makeSyntheticEcpayRuntime(
          paymentRuntimeFromEnv(stage, { fetchFn: denyOutbound }),
        );
        const current = await buildStack(stage, runtime, peerDatabase);
        const read = () =>
          charges.withOrder(orderId, (session) => session.load());
        if (when === "after")
          await current.chargeService.onTripCompleted(event);
        const first = await read();
        expect(first).toMatchObject({
          status: "failed",
          nextOperation: "capture",
          attemptCount: 1,
          amountMinor: 8500,
          lastError: "unavailable",
        });
        const card = await bindCard(
          current.methodService,
          account.owner,
          ecpayCredential("switch"),
        );
        await expect(
          current.bookingService.createRide(
            account.owner,
            await createQuoteCommand(account.identity, card.paymentMethodId),
            randomUUID(),
          ),
        ).rejects.toMatchObject({ code: "pending_payment_block" });
        const retryAt = new Date(first!.retryAt!);
        await current.chargeService.processOrder(orderId, retryAt);
        expect(await read()).toMatchObject({
          status: "captured",
          provider: "fake",
          paymentId: first!.paymentId,
          amountMinor: 8500,
          attemptCount: 2,
          providerCaptureRef: expect.stringMatching(/^synthetic_capture_/),
        });
        expect(runtime.provider.capture).not.toHaveBeenCalled();
        expect(runtime.provider.readCapture).not.toHaveBeenCalled();
        await expect(
          current.bookingService.createRide(
            account.owner,
            await createQuoteCommand(account.identity, fake.paymentMethodId),
            randomUUID(),
          ),
        ).rejects.toMatchObject({ code: "not_found" });
        const fresh = await current.bookingService.createRide(
          account.owner,
          await createQuoteCommand(account.identity, card.paymentMethodId),
          randomUUID(),
        );
        const stageOrder = fresh.ride.order.orderId;
        await current.chargeService.onTripCompleted(
          await completeRide(stageOrder, 9200),
        );
        const captured = await charges.withOrder(stageOrder, (session) =>
          session.load(),
        );
        expect(captured).toMatchObject({
          provider: "ecpay",
          status: "captured",
          attemptCount: 1,
          amountMinor: 9200,
        });
        expect(runtime.provider.capture).toHaveBeenCalledTimes(1);
        expect(runtime.provider.capture).toHaveBeenCalledWith(
          expect.objectContaining({
            idempotencyKey: captured!.key,
            passengerId: account.owner,
            currency: "TWD",
            amountMinor: 9200,
          }),
        );
        expect(externalRequests).toBe(0);
      },
      30000,
    );

    it("limits review B to dev Stage, sends one capture only after its due time, and keeps the Stage receipt on rollback", async () => {
      const { sim, stage } = makeEnvBases(keyRingJson());
      const stageRuntime = () =>
        makeSyntheticEcpayRuntime(
          paymentRuntimeFromEnv(stage, { fetchFn: denyOutbound }),
        );
      const outside = await buildStack(stage, stageRuntime());
      const verifiedPhone = "+886900000011";
      const account = await createAccount(verifiedPhone);
      const credential = ecpayCredential("stage");
      const command = { providerToken: credential };
      const retry = { scenario: "retry_once", verifiedPhone };
      expect(outside.chargeService.reviewPaymentProvider()).toBe("unavailable");
      await expect(
        outside.methodService.bind(account.owner, command, retry),
      ).rejects.toMatchObject({ code: "validation_error" });
      stage.PAX_REVIEW_DEMO_ENABLED = "true";
      const runtime = stageRuntime();
      const current = await buildStack(stage, runtime);
      expect(current.chargeService.reviewPaymentProvider()).toBe("ecpay");
      const { app } = await mountMethodHttp(
        current.methodService,
        account.accessToken,
      );
      const base = (await app.getUrl()) + "/api/passenger-app/payment-methods";
      const post = (accessToken: string, scenario: string) =>
        denyOutbound(base + "?review_capture=" + scenario, {
          method: "POST",
          headers: {
            authorization: "Bearer " + accessToken,
            "content-type": "application/json",
          },
          body: JSON.stringify(command),
        });
      const ordinary = await createAccount();
      expect((await post(ordinary.accessToken, "retry_once")).status).toBe(400);
      expect((await post(account.accessToken, "success")).status).toBe(400);
      await expect(
        current.methodService.bind(account.owner, {
          providerToken: fakeCredential("stale"),
        }),
      ).rejects.toMatchObject({ code: "validation_error" });
      expect(runtime.provider.bind).not.toHaveBeenCalled();
      const result = await post(account.accessToken, "retry_once");
      expect(result.status).toBe(201);
      const { data } = await result.json();
      expect(data.status).toBe("completed");
      const methodId = data.method.payment_method_id;
      expect(methodId).toEqual(expect.any(String));
      expect(
        (await (await post(account.accessToken, "retry_once")).json()).data,
      ).toEqual(data);
      await expect(
        current.methodService.bind(account.owner, command),
      ).rejects.toMatchObject({ code: "invalid_credential" });
      expect(runtime.provider.bind).toHaveBeenCalledTimes(1);
      const orderId = (
        await current.bookingService.createRide(
          account.owner,
          await createQuoteCommand(account.identity, methodId),
          randomUUID(),
        )
      ).ride.order.orderId;
      const read = () =>
        charges.withOrder(orderId, (session) => session.load());
      // An in-flight Stage trip must not turn into invalid_method on a
      // rolling rollback. No fresh capture or readback is possible on fake.
      const temporary = await buildStack(
        sim,
        paymentRuntimeFromEnv(sim),
        peerDatabase,
      );
      await temporary.chargeService.onTripCompleted(
        await completeRide(orderId, 8500),
      );
      const deferred = await read();
      expect(deferred).toMatchObject({
        provider: "ecpay",
        amountMinor: 8500,
        status: "failed",
        attemptCount: 0,
        nextOperation: "capture",
        lastError: "unavailable",
      });
      expect(
        await charges.listDueOrders(100, temporary.chargeService.deferEcpay),
      ).not.toContain(orderId);
      await temporary.chargeService.processOrder(orderId);
      expect(await read()).toEqual(deferred);
      const resumed = await buildStack(stage, runtime);
      expect(
        await charges.listDueOrders(100, resumed.chargeService.deferEcpay),
      ).toContain(orderId);
      await resumed.chargeService.processOrder(orderId);
      const first = await read();
      expect(first).toMatchObject({
        status: "failed",
        provider: "ecpay",
        attemptCount: 1,
        lastError: "unavailable",
        nextOperation: "capture",
        amountMinor: 8500,
      });
      expect(runtime.provider.capture).not.toHaveBeenCalled();
      await expect(
        current.bookingService.createRide(
          account.owner,
          await createQuoteCommand(account.identity, methodId),
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: "pending_payment_block" });
      expect(first!.paymentId).toBe(deferred!.paymentId);
      expect(first!.key).toBe(deferred!.key);
      const workerRuntime = stageRuntime();
      const worker = await buildStack(stage, workerRuntime, peerDatabase);
      const due = new Date(first!.retryAt!);
      await worker.chargeService.processOrder(
        orderId,
        new Date(due.getTime() - 1),
      );
      expect(workerRuntime.provider.capture).not.toHaveBeenCalled();
      await worker.chargeService.processOrder(orderId, due);
      await worker.chargeService.processOrder(orderId, due);
      expect(workerRuntime.provider.capture).toHaveBeenCalledTimes(1);
      expect(workerRuntime.provider.capture).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: first!.key,
          passengerId: account.owner,
          currency: "TWD",
          amountMinor: 8500,
        }),
      );
      const completed = await read();
      expect(completed).toMatchObject({
        status: "captured",
        provider: "ecpay",
        paymentId: first!.paymentId,
        amountMinor: 8500,
        attemptCount: 2,
      });
      const receipt = await worker.methodService.getReceiptDisplay(
        account.owner,
        methodId,
      );
      expect(receipt).toBe("VISA ••••" + data.method.last4);
      const rolledBack = await buildStack(sim, paymentRuntimeFromEnv(sim));
      expect(rolledBack.chargeService.reviewPaymentProvider()).toBe("fake");
      expect(
        (await rolledBack.methodService.list(account.owner)).methods,
      ).toEqual([]);
      await expect(
        rolledBack.bookingService.createRide(
          account.owner,
          await createQuoteCommand(account.identity, methodId),
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(
        (await rolledBack.bookingService.getRide(account.owner, orderId)).order
          .orderId,
      ).toBe(orderId);
      expect(
        await rolledBack.methodService.getReceiptDisplay(
          account.owner,
          methodId,
        ),
      ).toBe(receipt);
      const card = await bindCard(
        rolledBack.methodService,
        account.owner,
        fakeCredential("return"),
      );
      await expect(
        rolledBack.bookingService.createRide(
          account.owner,
          await createQuoteCommand(account.identity, card.paymentMethodId),
          randomUUID(),
        ),
      ).resolves.toHaveProperty("ride.order.orderId");
      expect(await read()).toEqual(completed);
      expect(externalRequests).toBe(0);
    }, 30000);

    it("4) preserves existing manual_recovery debt across provider switch and blocks booking even with a valid new ECPay card", async () => {
      const ring = keyRingJson();
      const { sim, stage } = makeEnvBases(ring);
      const simRuntime = paymentRuntimeFromEnv(sim, { fetchFn: denyOutbound });
      const stageRaw = paymentRuntimeFromEnv(stage, { fetchFn: denyOutbound });
      const ecpayRuntime = makeSyntheticEcpayRuntime(stageRaw);
      const account = await createAccount();

      const simStack = await buildStack(sim, simRuntime);
      const f1 = await bindCard(
        simStack.methodService,
        account.owner,
        fakeCredential("debt"),
      );
      const debtCmd = await createQuoteCommand(
        account.identity,
        f1.paymentMethodId,
      );
      const debtOrder = (
        await simStack.bookingService.createRide(
          account.owner,
          debtCmd,
          randomUUID(),
        )
      ).ride.order.orderId;
      const ev = await completeRide(debtOrder, 8500);

      // Force a definitive failure into manual_recovery via stage capture handler
      // (matching the original F03 probe where fake card completed under ecpay).
      const stageStack = await buildStack(stage, ecpayRuntime);
      await stageStack.chargeService.onTripCompleted(ev);
      const chargeState = await charges.withOrder(debtOrder, (s) => s.load());
      expect(chargeState?.status).toBe("manual_recovery");
      expect(chargeState?.lastError).toBe("invalid_method");
      expect(chargeState?.amountMinor).toBe(8500);

      const e1 = await bindCard(
        stageStack.methodService,
        account.owner,
        ecpayCredential("debt"),
      );
      const countsBefore = await countOwnerRows(account.owner);
      await expect(
        stageStack.bookingService.createRide(
          account.owner,
          await createQuoteCommand(account.identity, e1.paymentMethodId),
          randomUUID(),
        ),
      ).rejects.toMatchObject({ status: 409, code: "pending_payment_block" });
      expect(await countOwnerRows(account.owner)).toEqual(countsBefore);
      expect(externalRequests).toBe(0);
    }, 30000);
  },
);
