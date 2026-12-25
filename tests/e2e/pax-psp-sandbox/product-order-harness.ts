/**
 * PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123 — product-level PostgreSQL + NestJS
 * controller harness for the ECPay Stage acceptance test.
 *
 * Mounts the real product controllers (`PaymentMethodController`,
 * `PaymentRefundController`, `PassengerBookingController`,
 * `PassengerReceiptController`) backed by an isolated migrated PostgreSQL
 * database (`PaymentPostgresHarness`) and the real `EcpayPaymentProvider` +
 * `PaymentTokenCipher` runtime from `paymentRuntimeFromEnv`.
 *
 * It also holds the product-side Stage steps (07 to 10) shared by the success
 * flow and by the declined / timeout / duplicate-callback scenarios of
 * SR-LIVE-FINANCE-001-DEV-4. The steps take the caller's `expect` and step
 * runner, so Playwright runs them against ECPay Stage and vitest rehearses the
 * same code against a simulated ECPay.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type {
  DriverDeclaredSurnameSnapshot,
  DriverPublicRegistrationCredential,
  VehiclePassengerDisclosureProfile,
} from "@drts/contracts";
import type { INestApplication } from "../../../apps/api/node_modules/@nestjs/common";
import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import type { PassengerRequestIdentity } from "../../../apps/api/src/common/auth/auth.types";
import { SnakeCaseExceptionFilter } from "../../../apps/api/src/common/snake-case.exception-filter";
import { SnakeCaseInterceptor } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { CertificateSupportRepository } from "../../../apps/api/src/modules/certificate-support/certificate-support.repository";
import { CertificateSupportService } from "../../../apps/api/src/modules/certificate-support/certificate-support.service";
import { FleetPartnerRepository } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.repository";
import { MultiTaxiService } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.service";
import {
  OWNED_MOBILITY_MULTI_TAXI_TRIP_COMPLETED_EVENT,
  OWNED_MOBILITY_TRIP_COMPLETED_EVENT,
  type OwnedMobilityMultiTaxiTripCompletedEvent,
} from "../../../apps/api/src/modules/owned-mobility/owned-mobility-events";
import { OwnedMobilityTaskEventsService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility-task-events.service";
import { OwnedMobilityService } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.service";
import { PassengerAccountService } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.service";
import { PassengerBookingController } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.controller";
import { PassengerBookingRepository } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.repository";
import { PassengerBookingService } from "../../../apps/api/src/modules/passenger-app/booking/passenger-booking.service";
import { PassengerFareRepository } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.repository";
import { PassengerFareService } from "../../../apps/api/src/modules/passenger-app/fare/passenger-fare.service";
import {
  ECPAY_STAGE_BASE_URL,
  EcpayPaymentProvider,
} from "../../../apps/api/src/modules/passenger-app/payment/ecpay-payment-provider";
import { paymentCapturePolicyFromEnv } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.config";
import { PaymentChargeWorker } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.worker";
import { PaymentMethodController } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.controller";
import type { PaymentCapturePolicy } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import { PaymentRefundController } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.controller";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import {
  paymentRuntimeFromEnv,
  type PaymentRuntime,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-runtime.config";
import type {
  MoneyResult,
  PaymentProviderPort,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-provider.port";
import type {
  EncryptedPaymentToken,
  PaymentTokenCipher,
} from "../../../apps/api/src/modules/passenger-app/payment/payment-token-cipher";
import { PassengerReceiptController } from "../../../apps/api/src/modules/passenger-app/receipt/passenger-receipt.controller";
import { PassengerPushDevicesRepository } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.repository";
import { PassengerPushDevicesService } from "../../../apps/api/src/modules/passenger-push-devices/passenger-push-devices.service";
import { RegulatoryRegistryRepository } from "../../../apps/api/src/modules/regulatory-registry/regulatory-registry.repository";
import {
  PaymentPostgresHarness,
  accountSigningFixture,
  syntheticPolicy,
} from "../../unit/pax-qa-20261009/payment-postgres-harness";
import {
  EVIDENCE_DIR,
  EVIDENCE_SCHEMA,
  Redactor,
  STAGE_TEST_CARD,
  StageStepRecorder,
  createRecordingFetch,
  createScenarioTransport,
  describeCallbackBodyShape,
  diagnoseEnvelopeVerification,
  digest12,
  extractCallbackBindCardIdAndRegister,
  type EcpayCallRecord,
  type ProductFindingRecord,
  type Scalar,
  type ScenarioCleanupRecord,
  type ScenarioTransport,
  type StageScenario,
  type StageScenarioReceipt,
  type StageTransport,
  type StepRecord,
} from "./evidence";

const requireApi = createRequire(
  path.resolve(process.cwd(), "apps/api/package.json"),
);
requireApi("reflect-metadata");
const { Module } = requireApi(
  "@nestjs/common",
) as typeof import("../../../apps/api/node_modules/@nestjs/common");
const { NestFactory, Reflector } = requireApi(
  "@nestjs/core",
) as typeof import("../../../apps/api/node_modules/@nestjs/core");
const { EventEmitter2 } = requireApi("eventemitter2") as {
  EventEmitter2: new () => {
    on(
      event: string,
      listener: (
        payload: OwnedMobilityMultiTaxiTripCompletedEvent,
      ) => Promise<void>,
    ): void;
    listenerCount(event: string): number;
    emitAsync(event: string, payload: unknown): Promise<unknown[]>;
  };
};

export const PLATFORM_BILLING_HEADERS = Object.freeze({
  "x-realm": "platform",
  "x-actor-type": "platform_admin",
  "x-actor-id": "qa-stage-ops",
  "x-scopes": "billing:write",
  "x-role-families": "platform",
});

export interface ObservedCaptureOutcome {
  idempotencyKey: string;
  status: MoneyResult["status"];
  errorCode: Extract<MoneyResult, { status: "failed" }>["error"] | null;
}

/**
 * Wraps a `PaymentProviderPort` solely to observe the actual return values of
 * `capture` and `readCapture` (`status` and `error` when failed) without
 * altering return values, thrown errors, or delegation to other methods.
 */
export function observeProviderCapture<T extends PaymentProviderPort>(
  provider: T,
): {
  provider: T;
  observedCaptures: ObservedCaptureOutcome[];
  observedReadbacks: ObservedCaptureOutcome[];
} {
  const observedCaptures: ObservedCaptureOutcome[] = [];
  const observedReadbacks: ObservedCaptureOutcome[] = [];
  const proxy = new Proxy(provider, {
    get(target, prop) {
      if (prop === "capture") {
        return async (
          command: Parameters<PaymentProviderPort["capture"]>[0],
        ): Promise<MoneyResult> => {
          const result = await target.capture(command);
          observedCaptures.push({
            idempotencyKey: command.idempotencyKey,
            status: result.status,
            errorCode: result.status === "failed" ? result.error : null,
          });
          return result;
        };
      }
      if (prop === "readCapture") {
        return async (idempotencyKey: string): Promise<MoneyResult> => {
          const result = await target.readCapture(idempotencyKey);
          observedReadbacks.push({
            idempotencyKey,
            status: result.status,
            errorCode: result.status === "failed" ? result.error : null,
          });
          return result;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { provider: proxy, observedCaptures, observedReadbacks };
}

export interface ProductOrderDatabaseInspection {
  pspTokens: Array<{
    payment_method_id: string;
    drts_passenger_id: string;
    psp_name: string;
    token_envelope: EncryptedPaymentToken | string | null;
    last4: string;
    card_type: string;
    expiry_month: string;
    expiry_year: string;
    is_default: boolean;
    status: string;
  }>;
  bookingHistories: Array<{
    order_id: string;
    drts_passenger_id: string;
    fare_snapshot_id: string;
  }>;
  ownedOrders: Array<{
    order_id: string;
    status: string;
    payment_method_token_ref: string | null;
    passenger_id: string | null;
  }>;
  completionOutbox: Array<{
    task_id: string;
    order_id: string;
    effect_type: string;
    status: string;
    attempt_count: number;
  }>;
  electronicReceipts: Array<{
    order_id: string;
    trip_id: string;
    payment_method_display: string | null;
    fleet_operator_name: string | null;
    driver_surname: string | null;
  }>;
  chargeRecords: Array<{
    payment_id: string;
    order_id: string;
    drts_passenger_id: string;
    payment_method_id: string | null;
    amount_minor: number;
    currency: string;
    status: string;
    attempt_count: number;
    readback_count: number;
    next_operation: string | null;
    provider_capture_ref: string | null;
    provider_refund_ref: string | null;
    last_error: string | null;
  }>;
  billingPayments: Array<{
    payment_id: string;
    order_id: string;
    provider_payment_ref: string;
    status: string;
    amount_minor: number;
    currency: string;
  }>;
  idempotencyKeys: Array<{
    idempotency_key: string;
    operation: string;
    entity_id: string;
    outcome: string;
    last_error: string | null;
  }>;
}

export interface ProductOrderStageContext {
  pg: PaymentPostgresHarness;
  app: INestApplication;
  apiOrigin: string;
  passengerId: string;
  accessToken: string;
  refreshToken: string;
  identity: PassengerRequestIdentity;
  fares: PassengerFareService;
  booking: PassengerBookingService;
  multi: MultiTaxiService;
  owned: OwnedMobilityService;
  certificates: CertificateSupportService;
  observedCaptures: readonly ObservedCaptureOutcome[];
  observedReadbacks: readonly ObservedCaptureOutcome[];
  capturePolicy: PaymentCapturePolicy;
  requestJson<T = Record<string, unknown>>(
    pathname: string,
    init?: RequestInit,
  ): Promise<{ status: number; headers: Headers; body: T }>;
  requestRaw(
    pathname: string,
    init?: RequestInit,
  ): Promise<{
    status: number;
    headers: Headers;
    buffer: Buffer;
    text: string;
  }>;
  createQuote(): Promise<{
    fareSnapshotId: string;
    scheduledAt: string;
    origin: { lat: number; lng: number; address: string };
    destination: { lat: number; lng: number; address: string };
  }>;
  completeProductOrder(
    orderId: string,
    fareMinor: number,
  ): Promise<{
    taskId: string;
    tripId: string;
    orderId: string;
    outboxStatus: string;
    outboxAttempts: number;
  }>;
  inspectDatabaseState(
    orderId?: string | null,
    paymentMethodId?: string | null,
  ): Promise<ProductOrderDatabaseInspection>;
  close(): Promise<void>;
}

export async function startProductOrderStageContext(params: {
  runtime: PaymentRuntime;
  passengerEmail: string;
}): Promise<ProductOrderStageContext> {
  accountSigningFixture();
  process.env.REQUIRE_SMS_VERIFICATION = "false";
  process.env.DRTS_INTERNAL_KEY = "";

  const capturePolicy = paymentCapturePolicyFromEnv(
    {
      PAX_PAYMENT_CAPTURE_ENABLED: "true",
      PAX_PAYMENT_CAPTURE_POLICY: JSON.stringify(syntheticPolicy),
    },
    params.runtime,
  );
  if (!capturePolicy) {
    throw new Error("payment_capture_policy_not_enabled");
  }

  const captureObserver = observeProviderCapture(params.runtime.provider);
  const observedRuntime: PaymentRuntime = {
    ...params.runtime,
    provider: captureObserver.provider,
  };

  const pg = new PaymentPostgresHarness();
  await pg.open();
  await pg.reset({
    runtime: observedRuntime,
    capturePolicy,
  });

  const auth = await pg.authenticatedAccount("email", params.passengerEmail);
  let bookingProfileReady = false;
  async function ensureBookingProfile() {
    if (bookingProfileReady) return;
    await pg.accounts.updateMe(auth.identity, {
      displayName: "Stage Product Order QA",
      contactPhone: "0900000000",
      contactConsent: true,
      termsVersion: "qa-terms",
      privacyVersion: "qa-privacy",
      feeAcknowledgementVersion: "qa-fees",
    });
    bookingProfileReady = true;
  }

  const { fares } = await pg.fareServices();

  const candidate = {
    driverId: "stage-synthetic-driver",
    vehicleId: "stage-synthetic-vehicle",
    etaMinutes: 5,
    operatingArea: "taipei",
    serviceBuckets: ["standard_taxi"],
  };
  const declaredSurname: DriverDeclaredSurnameSnapshot = {
    driverSurname: "歐陽",
    driverSurnameSource: "driver_profile_declared",
    driverSurnameProfileUpdatedAt: "2025-01-01T00:00:00.000Z",
  };
  const registry = {
    prepareMatchingSuppressions: () => undefined,
    assertCurrentMatchingSuppressionClear: () => undefined,
    getEligibleCandidates: () => [candidate],
    getVehicleDispatchability: () => true,
    getDriverAvailability: () => true,
    getVehicleLicenseType: () => "multi_purpose_taxi",
    getVehiclePassengerDisclosureProfile:
      (): VehiclePassengerDisclosureProfile => ({
        vehicleId: candidate.vehicleId,
        make: "QA synthetic make",
        model: "QA synthetic model",
        modelYear: 2025,
        doorCount: 4,
        color: "white",
        status: "complete",
        missingFieldCodes: [],
        verifiedByActorId: "qa-synthetic-verifier",
        verifiedAt: "2025-01-01T00:00:00.000Z",
        sourceSubmissionId: null,
        version: 1,
        updatedAt: "2025-01-01T00:00:00.000Z",
      }),
    getDriverPublicRegistrationCredential:
      (): DriverPublicRegistrationCredential => ({
        driverId: candidate.driverId,
        registrationNo: "QA-SYNTHETIC-0042",
        registrationArea: "QA",
        effectiveFrom: "2025-01-01T00:00:00.000Z",
        effectiveUntil: "2099-01-01T00:00:00.000Z",
        status: "verified_active",
        maskedDisplay: "••••0042",
        verifiedByActorId: "qa-synthetic-verifier",
        verifiedAt: "2025-01-01T00:00:00.000Z",
        sourceSubmissionId: null,
        version: 1,
        updatedAt: "2025-01-01T00:00:00.000Z",
      }),
    getDriverCompletionReceiptIdentity: async () => ({
      surname: declaredSurname,
      driverRegistrationMasked: "••••0042",
    }),
    getDriverDeclaredSurnameSnapshot: () => declaredSurname,
    listVehicles: () => [
      { vehicleId: candidate.vehicleId, plateNo: "TPE-8500" },
    ],
    listDrivers: () => [
      { driverId: candidate.driverId, name: "QA synthetic driver" },
    ],
  };

  const now = new Date().toISOString();
  const authorizationId = randomUUID();
  await pg.taxi.persistAuthorization({
    authorizationId,
    operatorId: "qa-synthetic-operator",
    authorityCode: "QA-SYNTHETIC",
    businessPlanVersion: "qa-stage-product-order",
    status: "approved",
    serviceAreaCodes: ["TPE"],
    activeFareVersionId: "taipei-20230401",
    effectiveFrom: "2023-04-01T00:00:00.000Z",
    effectiveUntil: null,
    createdAt: now,
    updatedAt: now,
  });
  await pg.taxi.persistVehicle({
    authorizationVehicleId: randomUUID(),
    authorizationId,
    vehicleId: candidate.vehicleId,
    status: "active",
    effectiveFrom: "2023-04-01T00:00:00.000Z",
    effectiveUntil: null,
  });

  const fleetPartnerRepository = new FleetPartnerRepository(pg.database);
  await fleetPartnerRepository.persistChanges({
    fleetPartners: [
      {
        fleetPartnerId: "fleet-stage-qa",
        legalName: "DRTS Stage 測試合作車隊（非正式）",
        displayName: "Stage QA Fleet",
        businessRegistrationNo: "00000000",
        contactName: "QA",
        contactPhone: "02-2944-0985",
        active: true,
        partnershipType: "business_dispatch_fleet",
        multiTaxiOperatorIds: ["qa-synthetic-operator"],
      },
    ],
  });

  const audit = new AuditNotificationService();
  const taskEvents = new OwnedMobilityTaskEventsService(
    new EventEmitter() as never,
  );
  const opsEvents = {
    publishOrderCreated() {},
    publishOrderUpdated() {},
    publishDispatchJobUpdated() {},
  };
  const owned = new OwnedMobilityService(
    registry as never,
    audit,
    {
      registerRecordingAttachmentListener() {},
      registerRecordingStateChangeListener() {},
    } as never,
    taskEvents,
    opsEvents as never,
    pg.owned,
  );
  await owned.onModuleInit();

  const regulatoryRegistryRepository = new RegulatoryRegistryRepository(
    pg.database,
  );
  Reflect.set(owned, "receiptFleetRepository", fleetPartnerRepository);
  Reflect.set(owned, "receiptRegistryRepository", regulatoryRegistryRepository);
  Reflect.set(owned, "receiptPaymentMethods", pg.methodService);

  const certificates = new CertificateSupportService(
    new CertificateSupportRepository(pg.database),
  );
  const emitter = new EventEmitter2();
  emitter.on(OWNED_MOBILITY_TRIP_COMPLETED_EVENT, async () => undefined);
  emitter.on(
    OWNED_MOBILITY_MULTI_TAXI_TRIP_COMPLETED_EVENT,
    async (event: OwnedMobilityMultiTaxiTripCompletedEvent) => {
      await certificates.writeCompletedTrip(event);
      await pg.chargeService.onTripCompleted(event);
    },
  );
  Reflect.set(owned, "eventEmitter", emitter);
  Reflect.set(owned, "multiTaxiRepository", pg.taxi);

  const multi = new MultiTaxiService(
    owned,
    pg.taxi,
    undefined,
    audit,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    certificates,
  );
  await multi.onModuleInit();

  const booking = new PassengerBookingService(
    new PassengerBookingRepository(pg.database),
    multi,
    new PassengerFareRepository(pg.database),
    pg.accountStore,
    undefined,
    new PassengerPushDevicesService(
      new PassengerPushDevicesRepository(pg.database),
    ),
  );

  Reflect.defineMetadata(
    "design:paramtypes",
    [PaymentMethodService, PassengerAccountService],
    PaymentMethodController,
  );
  Reflect.defineMetadata(
    "design:paramtypes",
    [PaymentRefundService],
    PaymentRefundController,
  );
  Reflect.defineMetadata(
    "design:paramtypes",
    [PassengerBookingService, MultiTaxiService],
    PassengerBookingController,
  );
  Reflect.defineMetadata(
    "design:paramtypes",
    [PassengerBookingService, MultiTaxiService],
    PassengerReceiptController,
  );

  @Module({
    controllers: [
      PaymentMethodController,
      PaymentRefundController,
      PassengerBookingController,
      PassengerReceiptController,
    ],
    providers: [
      { provide: PaymentMethodService, useValue: pg.methodService },
      { provide: PassengerAccountService, useValue: pg.accounts },
      { provide: PaymentRefundService, useValue: pg.refundService },
      { provide: PassengerBookingService, useValue: booking },
      { provide: MultiTaxiService, useValue: multi },
    ],
  })
  class ProductOrderStageHttpModule {}

  const app = await NestFactory.create(ProductOrderStageHttpModule, {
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
      pg.accounts,
    ),
  );
  app.useGlobalInterceptors(new SnakeCaseInterceptor());
  app.useGlobalFilters(new SnakeCaseExceptionFilter());
  await app.listen(0, "127.0.0.1");
  const address = app.getHttpServer().address() as AddressInfo;
  const apiOrigin = `http://127.0.0.1:${address.port}`;

  async function requestRaw(pathname: string, init?: RequestInit) {
    const response = await fetch(`${apiOrigin}${pathname}`, init);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return {
      status: response.status,
      headers: response.headers,
      buffer,
      text: buffer.toString("utf8"),
    };
  }

  async function requestJson<T = Record<string, unknown>>(
    pathname: string,
    init?: RequestInit,
  ) {
    const raw = await requestRaw(pathname, init);
    let body: T;
    try {
      body = JSON.parse(raw.text) as T;
    } catch {
      body = raw.text as unknown as T;
    }
    return {
      status: raw.status,
      headers: raw.headers,
      body,
    };
  }

  async function createQuote() {
    await ensureBookingProfile();
    const origin = {
      lat: 25.08,
      lng: 121.55,
      address: "台北市中山區北安路501號",
    };
    const destination = {
      lat: 25.1,
      lng: 121.57,
      address: "台北市內湖區內湖路一段360號",
    };
    const scheduledAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const quote = await fares.quote(auth.identity, {
      originLat: origin.lat,
      originLng: origin.lng,
      destinationLat: destination.lat,
      destinationLng: destination.lng,
      scheduledAt,
    });
    if (quote.serviceAreaResult !== "serviceable" || !quote.fareSnapshotId) {
      throw new Error(
        `fare_quote_not_serviceable:${quote.serviceAreaResult ?? "none"}`,
      );
    }
    return {
      fareSnapshotId: quote.fareSnapshotId,
      scheduledAt,
      origin,
      destination,
    };
  }

  async function completeProductOrder(orderId: string, fareMinor: number) {
    const job = await owned.dispatchOrder(orderId, { mode: "auto" });
    const assignment = await owned.assignDispatch({
      dispatchJobId: job.dispatchJobId,
      vehicleId: candidate.vehicleId,
      driverId: candidate.driverId,
    });
    const t0 = Date.now();
    const acceptedAt = new Date(t0 - 15 * 60_000).toISOString();
    const departedAt = new Date(t0 - 12 * 60_000).toISOString();
    const arrivedAt = new Date(t0 - 8 * 60_000).toISOString();
    const startedAt = new Date(t0 - 6 * 60_000).toISOString();
    const completedAt = new Date(t0).toISOString();

    await owned.acceptDriverTask(assignment.taskId, { acceptedAt });
    await owned.departDriverTask(assignment.taskId, {
      departedAt,
      currentLocation: { lat: 25.08, lng: 121.55 },
    });
    await owned.arrivedPickup(assignment.taskId, { arrivedAt });
    await owned.startDriverTask(assignment.taskId, { startedAt });
    await owned.completeDriverTask(
      assignment.taskId,
      {
        completedAt,
        actualDistanceKm: 1.25,
        actualDurationSec: 360,
        fare: { amountMinor: fareMinor, currency: "TWD" },
        proof: { photos: [] },
        actualFareBreakdown: {
          startMinor: fareMinor,
          distanceMinor: 0,
          delayMinor: 0,
          nightMinor: 0,
        },
      },
      `stage-driver-complete:${orderId}`,
    );
    while (Reflect.get(owned, "driverCompletionOutboxDrainPromise")) {
      await Reflect.get(owned, "driverCompletionOutboxDrainPromise");
    }

    const outboxResult = await pg.pool!.query<{
      task_id: string;
      order_id: string;
      status: string;
      attempt_count: number;
      last_error: string | null;
    }>(
      `SELECT task_id, order_id, status, attempt_count, last_error
       FROM ops.driver_completion_outbox
       WHERE order_id = $1 AND effect_type = 'multi_taxi_certificate'`,
      [orderId],
    );
    const outboxRow = outboxResult.rows[0];
    if (!outboxRow) {
      throw new Error("completion_outbox_row_missing");
    }
    if (outboxRow.status !== "delivered" && outboxRow.last_error) {
      throw new Error(
        `completion_outbox_delivery_failed:${outboxRow.status}:${outboxRow.last_error}`,
      );
    }
    return {
      taskId: assignment.taskId,
      tripId: assignment.taskId,
      orderId,
      outboxStatus: outboxRow.status,
      outboxAttempts: Number(outboxRow.attempt_count),
    };
  }

  async function inspectDatabaseState(
    orderId?: string | null,
    paymentMethodId?: string | null,
  ): Promise<ProductOrderDatabaseInspection> {
    const [
      pspTokens,
      bookingHistories,
      ownedOrders,
      completionOutbox,
      electronicReceipts,
      chargeRecords,
      billingPayments,
      idempotencyKeys,
    ] = await Promise.all([
      pg.pool!.query<{
        payment_method_id: string;
        drts_passenger_id: string;
        psp_name: string;
        token_envelope: EncryptedPaymentToken | string | null;
        last4: string;
        card_type: string;
        expiry_month: string;
        expiry_year: string;
        is_default: boolean;
        status: string;
      }>(
        `SELECT payment_method_id::text AS payment_method_id,
                drts_passenger_id,
                provider AS psp_name,
                token_envelope,
                last4,
                card_type,
                expiry_month,
                expiry_year,
                is_default,
                status
         FROM passenger.psp_tokens
         WHERE drts_passenger_id = $1
           AND ($2::text IS NULL OR payment_method_id::text = $2)
         ORDER BY created_at ASC`,
        [auth.owner, paymentMethodId ?? null],
      ),
      pg.pool!.query<{
        order_id: string;
        drts_passenger_id: string;
        fare_snapshot_id: string;
      }>(
        `SELECT order_id::text AS order_id,
                drts_passenger_id,
                fare_snapshot_id::text AS fare_snapshot_id
         FROM passenger.booking_histories
         WHERE drts_passenger_id = $1
           AND ($2::text IS NULL OR order_id::text = $2)
         ORDER BY created_at ASC`,
        [auth.owner, orderId ?? null],
      ),
      pg.pool!.query<{
        order_id: string;
        status: string;
        payment_method_token_ref: string | null;
        passenger_id: string | null;
      }>(
        `SELECT order_id,
                status,
                record->>'paymentMethodTokenRef' AS payment_method_token_ref,
                record->'passenger'->>'passengerId' AS passenger_id
         FROM ops.phase1_owned_orders
         WHERE record->'passenger'->>'passengerId' = $1
           AND ($2::text IS NULL OR order_id = $2)
         ORDER BY order_id ASC`,
        [auth.owner, orderId ?? null],
      ),
      pg.pool!.query<{
        task_id: string;
        order_id: string;
        effect_type: string;
        status: string;
        attempt_count: number;
      }>(
        `SELECT task_id, order_id, effect_type, status, attempt_count
         FROM ops.driver_completion_outbox
         WHERE order_id IN (
                 SELECT order_id::text
                 FROM passenger.booking_histories
                 WHERE drts_passenger_id = $1
               )
           AND ($2::text IS NULL OR order_id = $2)
         ORDER BY order_id ASC`,
        [auth.owner, orderId ?? null],
      ),
      pg.pool!.query<{
        order_id: string;
        trip_id: string;
        payment_method_display: string | null;
        fleet_operator_name: string | null;
        driver_surname: string | null;
      }>(
        `SELECT order_id,
                COALESCE(record->>'tripId', record->>'trip_id', '') AS trip_id,
                record->'e04Snapshot'->>'paymentMethodDisplay' AS payment_method_display,
                record->'e04Snapshot'->>'fleetOperatorName' AS fleet_operator_name,
                record->'e04Snapshot'->>'driverSurname' AS driver_surname
         FROM reporting.multi_taxi_electronic_receipts
         WHERE order_id IN (
                 SELECT order_id::text
                 FROM passenger.booking_histories
                 WHERE drts_passenger_id = $1
               )
           AND ($2::text IS NULL OR order_id = $2)
         ORDER BY order_id ASC`,
        [auth.owner, orderId ?? null],
      ),
      pg.pool!.query<{
        payment_id: string;
        order_id: string;
        drts_passenger_id: string;
        payment_method_id: string | null;
        amount_minor: number;
        currency: string;
        status: string;
        attempt_count: number;
        readback_count: number;
        next_operation: string | null;
        provider_capture_ref: string | null;
        provider_refund_ref: string | null;
        last_error: string | null;
      }>(
        `SELECT payment_id,
                order_id::text AS order_id,
                drts_passenger_id,
                payment_method_id::text AS payment_method_id,
                amount_minor,
                currency,
                status,
                attempt_count,
                readback_count,
                next_operation,
                provider_capture_ref,
                provider_refund_ref,
                last_error_code AS last_error
         FROM passenger.payment_charge_records
         WHERE drts_passenger_id = $1
           AND ($2::text IS NULL OR order_id::text = $2)
         ORDER BY order_id ASC`,
        [auth.owner, orderId ?? null],
      ),
      pg.pool!.query<{
        payment_id: string;
        order_id: string;
        provider_payment_ref: string;
        status: string;
        amount_minor: number;
        currency: string;
      }>(
        `SELECT payment_id, order_id, provider_payment_ref, status, amount_minor, currency
         FROM billing.multi_taxi_passenger_payments
         WHERE order_id IN (
                 SELECT order_id::text
                 FROM passenger.booking_histories
                 WHERE drts_passenger_id = $1
               )
           AND ($2::text IS NULL OR order_id = $2)
         ORDER BY order_id ASC`,
        [auth.owner, orderId ?? null],
      ),
      pg.pool!.query<{
        idempotency_key: string;
        operation: string;
        entity_id: string;
        outcome: string;
        last_error: string | null;
      }>(
        `SELECT idempotency_key,
                operation,
                entity_id::text AS entity_id,
                outcome,
                error_code AS last_error
         FROM passenger.payment_idempotency_keys
         WHERE drts_passenger_id = $1
         ORDER BY idempotency_key ASC`,
        [auth.owner],
      ),
    ]);

    return {
      pspTokens: pspTokens.rows,
      bookingHistories: bookingHistories.rows,
      ownedOrders: ownedOrders.rows,
      completionOutbox: completionOutbox.rows,
      electronicReceipts: electronicReceipts.rows,
      chargeRecords: chargeRecords.rows.map((row) => ({
        ...row,
        amount_minor: Number(row.amount_minor),
        attempt_count: Number(row.attempt_count),
        readback_count: Number(row.readback_count),
      })),
      billingPayments: billingPayments.rows.map((row) => ({
        ...row,
        amount_minor: Number(row.amount_minor),
      })),
      idempotencyKeys: idempotencyKeys.rows,
    };
  }

  async function close() {
    try {
      await owned.onModuleDestroy();
    } catch {
      // ignore shutdown error during teardown
    }
    try {
      await app.close();
    } finally {
      await pg.close();
    }
  }

  return {
    pg,
    app,
    apiOrigin,
    passengerId: auth.owner,
    accessToken: auth.session.accessToken,
    refreshToken: auth.session.refreshToken,
    identity: auth.identity,
    fares,
    booking,
    multi,
    owned,
    certificates,
    observedCaptures: captureObserver.observedCaptures,
    observedReadbacks: captureObserver.observedReadbacks,
    capturePolicy,
    requestJson,
    requestRaw,
    createQuote,
    completeProductOrder,
    inspectDatabaseState,
    close,
  };
}

export const CHARGE_AMOUNT_TWD = 85;
export const CHARGE_AMOUNT_MINOR = CHARGE_AMOUNT_TWD * 100;

/** The matchers the shared steps use; Playwright's and vitest's both fit. */
interface StageMatchers {
  toBe(expected: unknown): void;
  toBeDefined(): void;
  toBeNull(): void;
  toBeTruthy(): void;
  toContain(expected: string): void;
  toHaveLength(expected: number): void;
  not: { toContain(expected: string): void };
}
export type StageExpect = (actual: unknown, message?: string) => StageMatchers;
export type StageRunStep = <T>(
  name: string,
  body: () => Promise<T>,
) => Promise<T>;

type Outcome = StepRecord["outcome"];

export interface StageRunSettings {
  candidateSha: string;
  merchantId: string;
  hashKey: string;
  hashIv: string;
  keyRing: string;
  runId: string | null;
  runAttempt: string;
  runKey: string;
  runUrl: string | null;
}

/** Reads the workflow's inputs and refuses anything but the ECPay sandbox. */
export function stageRunSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): StageRunSettings {
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`missing_required_env:${name}`);
    return value;
  };
  const candidateSha = required("PAX_PSP_SANDBOX_CANDIDATE_SHA");
  if (!/^[0-9a-f]{40}$/.test(candidateSha))
    throw new Error("candidate_sha_must_be_a_full_commit_sha");
  if (env.PSP_SANDBOX !== "true") {
    throw new Error(
      "refusing_non_sandbox_psp: PSP_SANDBOX must be exactly true",
    );
  }
  const runAttempt = env.GITHUB_RUN_ATTEMPT ?? "1";
  const runId = env.GITHUB_RUN_ID ?? null;
  return {
    candidateSha,
    merchantId: required("PSP_MERCHANT_ID"),
    hashKey: required("PSP_HASH_KEY"),
    hashIv: required("PSP_HASH_IV"),
    keyRing: required("PSP_TOKEN_ENCRYPTION_KEY_NAME"),
    runId,
    runAttempt,
    runKey: `${runId ?? `local${Date.now()}`}-${runAttempt}`,
    runUrl:
      env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && runId
        ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}/attempts/${runAttempt}`
        : null,
  };
}

/** Values of the {activeKeyId, keys:{id: base64}} ring, for masking only. */
function keyRingValues(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as { keys?: Record<string, unknown> };
    return Object.values(parsed.keys ?? {}).filter(
      (value): value is string => typeof value === "string",
    );
  } catch {
    return [];
  }
}

/** What the steps have established so far; each field is set by one step. */
export interface StageFlowFacts {
  orderResultBody: string | null;
  bindCardId: string | null;
  paymentMethodId: string | null;
  bindOperationKey: string | null;
  threeDPerformed: boolean;
  callbackVerifiedByController: boolean;
  bindingIdempotencyVerified: boolean;
  productOrderId: string | null;
  productPaymentId: string | null;
  bookingIdempotencyVerified: boolean;
  unsettledDeleteBlocked409: boolean;
  captureCompleted: boolean;
  captureIdempotencyVerified: boolean;
  ledgerSingleEntryVerified: boolean;
  receiptVerified: boolean;
  refundRecorded: boolean;
  refundControllerStatus: number | null;
  refundRecordStatus: string | null;
  refundIdempotencyKey: string | null;
  unbound: boolean | null;
  unboundViaController: boolean;
}

export interface StageFlow {
  readonly taskId: string;
  readonly settings: StageRunSettings;
  readonly ctx: ProductOrderStageContext;
  readonly provider: EcpayPaymentProvider;
  /** For calls the test makes itself; the product never uses it. */
  readonly directProvider: EcpayPaymentProvider;
  readonly cipher: PaymentTokenCipher;
  readonly redactor: Redactor;
  readonly calls: EcpayCallRecord[];
  readonly testInitiatedCalls: EcpayCallRecord[];
  readonly scenarioTransport: ScenarioTransport | null;
  readonly recorder: StageStepRecorder;
  readonly expect: StageExpect;
  readonly merchantMemberId: string;
  readonly environment: Record<string, Scalar>;
  readonly productFindings: ProductFindingRecord[];
  readonly screenshots: string[];
  readonly facts: StageFlowFacts;
  /** Receipt sections, filled by the step that establishes them. */
  readonly sections: {
    callbackDelivery: Record<string, Scalar>;
    productOrder: Record<string, Scalar>;
    paymentOutcome: Record<string, Scalar>;
  };
}

/**
 * Starts one isolated passenger against ECPay Stage. A `scenario` adds the
 * transport that observes capture requests (and drops one response for
 * `timeout`) and keeps the test's own calls out of `calls`.
 */
export async function openStageFlow(params: {
  taskId: string;
  settings: StageRunSettings;
  passengerEmail: string;
  expect: StageExpect;
  runStep: StageRunStep;
  scenario?: StageScenario;
  network?: StageTransport;
}): Promise<StageFlow> {
  const { settings, scenario, network } = params;
  const { merchantId, hashKey, hashIv, keyRing } = settings;
  const redactor = new Redactor([merchantId, hashKey, hashIv, keyRing]);
  for (const value of keyRingValues(keyRing)) redactor.add(value);
  mkdirSync(path.join(EVIDENCE_DIR, "screenshots"), { recursive: true });

  const recorder = new StageStepRecorder(redactor, params.runStep);
  const calls: EcpayCallRecord[] = [];
  const testInitiatedCalls: EcpayCallRecord[] = [];
  const scenarioTransport = scenario
    ? createScenarioTransport({
        merchantId,
        hashKey,
        hashIv,
        redactor,
        discardFirstCaptureResponse: scenario === "timeout",
        ...(network ? { transport: network } : {}),
      })
    : null;

  function stageRuntime(
    records: EcpayCallRecord[],
    transport: StageTransport | undefined,
  ) {
    const runtime = paymentRuntimeFromEnv(
      {
        PSP_PROVIDER: "ecpay",
        PSP_MERCHANT_ID: merchantId,
        PSP_HASH_KEY: hashKey,
        PSP_HASH_IV: hashIv,
        PSP_SANDBOX: "true",
        PSP_TOKEN_ENCRYPTION_KEY_NAME: keyRing,
      },
      {
        fetchFn: createRecordingFetch({
          merchantId,
          hashKey,
          hashIv,
          redactor,
          records,
          currentStep: () => recorder.current,
          ...(transport ? { transport } : {}),
        }),
      },
    );
    const { provider, cipher } = runtime;
    if (!(provider instanceof EcpayPaymentProvider) || !cipher) {
      throw new Error("payment_runtime_did_not_select_ecpay");
    }
    if (!provider.sandbox || provider.baseUrl !== ECPAY_STAGE_BASE_URL) {
      throw new Error("refusing_non_stage_ecpay_endpoint");
    }
    return { runtime, provider, cipher };
  }

  const { runtime, provider, cipher } = stageRuntime(
    calls,
    scenarioTransport?.transport ?? network,
  );
  const directProvider = scenario
    ? stageRuntime(testInitiatedCalls, network).provider
    : provider;

  const ctx = await startProductOrderStageContext({
    runtime,
    passengerEmail: params.passengerEmail,
  });
  redactor.add(ctx.accessToken);
  redactor.add(ctx.refreshToken);
  const merchantMemberId = provider.deriveMerchantMemberId(ctx.passengerId);
  redactor.add(merchantMemberId);

  return {
    taskId: params.taskId,
    settings,
    ctx,
    provider,
    directProvider,
    cipher,
    redactor,
    calls,
    testInitiatedCalls,
    scenarioTransport,
    recorder,
    expect: params.expect,
    merchantMemberId,
    environment: {
      provider: provider.name,
      serverType: provider.serverType,
      baseUrl: provider.baseUrl,
      paymentBaseUrl: provider.paymentBaseUrl,
      sdkScriptUrl: provider.sdkScriptUrl,
      runner: process.env.RUNNER_ENVIRONMENT ?? null,
      runnerOs: process.env.RUNNER_OS ?? null,
      passengerId: ctx.passengerId,
      merchantMemberId_sha12: digest12(merchantMemberId),
      testCard_last4: STAGE_TEST_CARD.last4,
      chargeAmountTwd: CHARGE_AMOUNT_TWD,
      chargeAmountMinor: CHARGE_AMOUNT_MINOR,
      isolatedPostgresDatabase: true,
      sharedDevDemoPreservedOnSim: true,
    },
    productFindings: [],
    screenshots: [],
    facts: {
      orderResultBody: null,
      bindCardId: null,
      paymentMethodId: null,
      bindOperationKey: null,
      threeDPerformed: false,
      callbackVerifiedByController: false,
      bindingIdempotencyVerified: false,
      productOrderId: null,
      productPaymentId: null,
      bookingIdempotencyVerified: false,
      unsettledDeleteBlocked409: false,
      captureCompleted: false,
      captureIdempotencyVerified: false,
      ledgerSingleEntryVerified: false,
      receiptVerified: false,
      refundRecorded: false,
      refundControllerStatus: null,
      refundRecordStatus: null,
      refundIdempotencyKey: null,
      unbound: null,
      unboundViaController: false,
    },
    sections: { callbackDelivery: {}, productOrder: {}, paymentOutcome: {} },
  };
}

/** Second half of step 06: hands ECPay's signed 3DS result to the product. */
export async function forwardOrderResult(
  flow: StageFlow,
  outcome: Outcome,
  captured: { body: string; method: string | null; url: string | null },
): Promise<void> {
  const { ctx, expect, facts, merchantMemberId, redactor } = flow;
  const { merchantId, hashKey, hashIv } = flow.settings;
  facts.orderResultBody = captured.body;
  for (const [key, value] of Object.entries(
    describeCallbackBodyShape(facts.orderResultBody!),
  ))
    outcome[key] = value;
  for (const [key, value] of Object.entries(
    diagnoseEnvelopeVerification({
      raw: facts.orderResultBody!,
      merchantId,
      hashKey,
      hashIv,
    }),
  ))
    outcome[key] = value;

  const extracted = extractCallbackBindCardIdAndRegister({
    raw: facts.orderResultBody!,
    merchantId,
    hashKey,
    hashIv,
    redactor,
  });
  if (extracted.bindCardId) {
    facts.bindCardId = extracted.bindCardId;
  }
  if (extracted.merchantMemberId) {
    outcome.merchantMemberId_sha12 = digest12(extracted.merchantMemberId);
    outcome.merchantMemberId_matches =
      extracted.merchantMemberId === merchantMemberId;
  }
  if (extracted.tradeNo) {
    outcome.tradeNo_sha12 = digest12(extracted.tradeNo);
  }
  if (extracted.merchantTradeNo) {
    outcome.merchantTradeNo_sha12 = digest12(extracted.merchantTradeNo);
  }

  // Forward the unmodified OrderResultURL form POST from ECPay Stage's 3DS
  // page to the mounted NestJS PaymentMethodController.
  const controllerResp = await ctx.requestJson<{
    data?: {
      status?: string;
      operation_key?: string;
      method?: {
        payment_method_id?: string;
        psp_name?: string;
        last4?: string;
        card_type?: string;
        expiry_month?: number;
        expiry_year?: number;
        is_default?: boolean;
        status?: string;
      };
    };
  }>("/api/passenger-app/payment-methods/ecpay/order-result", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: facts.orderResultBody!,
  });

  outcome.controllerEndpoint =
    "POST /api/passenger-app/payment-methods/ecpay/order-result";
  outcome.controllerHttpStatus = controllerResp.status;
  const bindData = controllerResp.body?.data;
  outcome.bindStatus = bindData?.status ?? null;
  facts.paymentMethodId = bindData?.method?.payment_method_id ?? null;
  outcome.paymentMethodId = facts.paymentMethodId;
  outcome.card_last4 = bindData?.method?.last4 ?? null;
  outcome.cardType = bindData?.method?.card_type ?? null;
  outcome.isDefault = bindData?.method?.is_default ?? null;

  expect(controllerResp.status).toBe(200);
  expect(bindData?.status).toBe("completed");
  expect(facts.paymentMethodId).toBeTruthy();
  expect(bindData?.method?.last4).toBe(STAGE_TEST_CARD.last4);
  facts.callbackVerifiedByController = true;

  flow.sections.callbackDelivery = {
    mode: "runner_intercepted_browser_order_result_forwarded_to_mounted_controller",
    explanation:
      "ECPay Stage 3DS page submitted a real form POST to OrderResultURL (/api/passenger-app/payment-methods/ecpay/order-result). Because the GitHub-hosted runner does not terminates public smarttransport.tw DNS, Playwright intercepted the browser navigation and forwarded the unmodified x-www-form-urlencoded body to the mounted NestJS PaymentMethodController.verifyOrderResult endpoint.",
    interceptedMethod: captured.method,
    interceptedPath: captured.url ? new URL(captured.url).pathname : null,
    forwardedControllerEndpoint:
      "POST /api/passenger-app/payment-methods/ecpay/order-result",
    forwardedControllerHttpStatus: controllerResp.status,
    fabricatedCallbackUsed: false,
  };
}

/** Steps 06b and 07: binding authorization released, card stored, replays. */
export async function verifyBoundCard(flow: StageFlow): Promise<void> {
  const { calls, cipher, ctx, expect, facts, recorder, redactor } = flow;
  await recorder.step("06b_cancel_binding_authorization", async (outcome) => {
    // PaymentMethodService.verifyNotification automatically invokes
    // provider.cancelBindingAuthorization (/Credit/DoAction Action=N) during
    // step 06_three_d_verification. Inspect the recorded call.
    const cancelCall = calls.find(
      (c) =>
        c.step === "06_three_d_verification" &&
        c.endpoint.endsWith("/Credit/DoAction"),
    );
    outcome.invokedBy = "PaymentMethodService.verifyNotification";
    outcome.attempted = cancelCall !== undefined;
    outcome.httpStatus = cancelCall?.httpStatus ?? null;
    outcome.transCode = cancelCall?.transCode ?? null;
    outcome.rtnCode = cancelCall?.rtnCode ?? null;
    outcome.rtnMsg = cancelCall?.rtnMsg ?? null;
    expect(cancelCall).toBeDefined();
  });

  await recorder.step("07_bound_card_masked", async (outcome) => {
    const listResp = await ctx.requestJson<{
      data?: {
        methods?: Array<{
          payment_method_id: string;
          last4: string;
          card_type: string;
          expiry_month: string;
          expiry_year: string;
          is_default: boolean;
        }>;
      };
    }>("/api/passenger-app/payment-methods", {
      method: "GET",
      headers: {
        authorization: `Bearer ${ctx.accessToken}`,
        accept: "application/json",
      },
    });
    expect(listResp.status).toBe(200);
    const methods = listResp.body?.data?.methods ?? [];
    expect(methods).toHaveLength(1);
    const listed = methods[0]!;
    expect(listed.payment_method_id).toBe(facts.paymentMethodId);
    expect(listed.last4).toBe(STAGE_TEST_CARD.last4);
    expect(listed.is_default).toBe(true);

    const dbState = await ctx.inspectDatabaseState(null, facts.paymentMethodId);
    expect(dbState.pspTokens).toHaveLength(1);
    const tokenRow = dbState.pspTokens[0]!;
    expect(tokenRow.payment_method_id).toBe(listed.payment_method_id);
    expect(tokenRow.status).toBe("active");
    expect(tokenRow.token_envelope).toBeTruthy();
    const serializedEnvelope =
      typeof tokenRow.token_envelope === "string"
        ? tokenRow.token_envelope
        : JSON.stringify(tokenRow.token_envelope);
    expect(serializedEnvelope).not.toContain(facts.bindCardId ?? "MISSING");

    const parsedEnvelope: EncryptedPaymentToken =
      typeof tokenRow.token_envelope === "string"
        ? (JSON.parse(tokenRow.token_envelope) as EncryptedPaymentToken)
        : tokenRow.token_envelope!;
    const decryptedBindCardId = cipher.decrypt(
      parsedEnvelope,
      ctx.passengerId,
      facts.paymentMethodId!,
    );
    redactor.add(decryptedBindCardId);
    if (!facts.bindCardId) facts.bindCardId = decryptedBindCardId;

    outcome.paymentMethodId = facts.paymentMethodId;
    outcome.bindCardId_sha12 = digest12(decryptedBindCardId);
    outcome.card_last4 = listed.last4;
    outcome.cardType = listed.card_type;
    outcome.expiry = `${listed.expiry_month}/${listed.expiry_year}`;
    outcome.isDefault = listed.is_default;
    outcome.last4_matches_test_card = listed.last4 === STAGE_TEST_CARD.last4;
    outcome.cipher_roundtrip = decryptedBindCardId === facts.bindCardId;
    expect(outcome.cipher_roundtrip).toBe(true);

    // Idempotency checks on binding callback / return endpoints:
    let bindingCallbackReplayCount = 0;
    // 1) Replay POST /api/passenger-app/payment-methods/ecpay/order-result
    const replayOrderResult = await ctx.requestJson<{
      data?: {
        status?: string;
        method?: { payment_method_id?: string };
      };
    }>("/api/passenger-app/payment-methods/ecpay/order-result", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: facts.orderResultBody!,
    });
    bindingCallbackReplayCount += 1;
    expect(replayOrderResult.status).toBe(200);
    expect(replayOrderResult.body?.data?.status).toBe("completed");
    expect(replayOrderResult.body?.data?.method?.payment_method_id).toBe(
      facts.paymentMethodId,
    );

    // 2) Replay POST /api/passenger-app/payment-methods/ecpay/callback -> "1|OK"
    const replayServerCallback = await ctx.requestRaw(
      "/api/passenger-app/payment-methods/ecpay/callback",
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: facts.orderResultBody!,
      },
    );
    bindingCallbackReplayCount += 1;
    expect(replayServerCallback.status).toBe(200);
    expect(replayServerCallback.text).toBe("1|OK");

    // 3) Replay POST /api/passenger-app/payment-methods/3ds-complete with passenger JWT
    const replay3dsComplete = await ctx.requestJson<{
      data?: {
        status?: string;
        method?: { payment_method_id?: string };
      };
    }>("/api/passenger-app/payment-methods/3ds-complete", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx.accessToken}`,
        "content-type": "application/json",
        ...(facts.bindOperationKey
          ? { "Idempotency-Key": facts.bindOperationKey }
          : {}),
        accept: "application/json",
      },
      body: JSON.stringify({
        envelope: facts.orderResultBody!,
        ...(facts.bindOperationKey
          ? { idempotencyKey: facts.bindOperationKey }
          : {}),
      }),
    });
    bindingCallbackReplayCount += 1;
    expect(replay3dsComplete.status).toBe(201);
    expect(replay3dsComplete.body?.data?.method?.payment_method_id).toBe(
      facts.paymentMethodId,
    );

    const dbAfterReplay = await ctx.inspectDatabaseState();
    expect(dbAfterReplay.pspTokens).toHaveLength(1);
    expect(bindingCallbackReplayCount).toBe(3);
    facts.bindingIdempotencyVerified = true;
    outcome.replayCount = bindingCallbackReplayCount;
    outcome.bindingCallbackReplayIdempotent = true;
    outcome.pspTokensRowCountAfterReplay = dbAfterReplay.pspTokens.length;
    flow.sections.callbackDelivery.replayCount = bindingCallbackReplayCount;
  });
}

/** Quotes and books one ride with the bound card. Makes no ECPay call. */
async function bookProductRide(
  flow: StageFlow,
  outcome: Outcome,
): Promise<void> {
  const { ctx, expect, facts } = flow;
  const { runKey } = flow.settings;
  // 1. Create a real fare quote and book the product ride with the bound facts.paymentMethodId
  const quote = await ctx.createQuote();
  const bookingRequestId = `stage-ride-book:${runKey}`;
  const bookingPayload = {
    origin: quote.origin,
    destination: quote.destination,
    scheduledAt: quote.scheduledAt,
    fareSnapshotId: quote.fareSnapshotId,
    paymentMethodId: facts.paymentMethodId,
    passengerConfirmedAt: new Date(Date.now() - 1_000).toISOString(),
  };
  const createRideResp = await ctx.requestJson<{
    data?: {
      ride?: {
        order?: {
          order_id?: string;
        };
      };
    };
  }>("/api/passenger-app/rides", {
    method: "POST",
    headers: {
      authorization: `Bearer ${ctx.accessToken}`,
      "content-type": "application/json",
      "x-request-id": bookingRequestId,
      accept: "application/json",
    },
    body: JSON.stringify(bookingPayload),
  });
  expect(createRideResp.status).toBe(201);
  const orderId = createRideResp.body?.data?.ride?.order?.order_id ?? null;
  expect(orderId).toBeTruthy();
  facts.productOrderId = orderId;
  outcome.orderId = orderId;

  // 2. Booking idempotency replay with the same x-request-id returns the exact same orderId
  const replayRideResp = await ctx.requestJson<{
    data?: {
      ride?: {
        order?: {
          order_id?: string;
        };
      };
    };
  }>("/api/passenger-app/rides", {
    method: "POST",
    headers: {
      authorization: `Bearer ${ctx.accessToken}`,
      "content-type": "application/json",
      "x-request-id": bookingRequestId,
      accept: "application/json",
    },
    body: JSON.stringify(bookingPayload),
  });
  expect(replayRideResp.status).toBe(201);
  expect(replayRideResp.body?.data?.ride?.order?.order_id).toBe(orderId);
  const dbAfterBookingReplay = await ctx.inspectDatabaseState(orderId);
  expect(dbAfterBookingReplay.bookingHistories).toHaveLength(1);
  expect(dbAfterBookingReplay.ownedOrders).toHaveLength(1);
  outcome.orderPaymentMethodId =
    dbAfterBookingReplay.ownedOrders[0]?.payment_method_token_ref ?? null;
  expect(outcome.orderPaymentMethodId).toBe(facts.paymentMethodId);
  facts.bookingIdempotencyVerified = true;
  outcome.bookingReplayIdempotent = true;

  // 3. Attempting to remove the bound card while the order is active/unsettled is blocked with 409 pending_payment_block
  const unsettledDeleteResp = await ctx.requestJson<{
    error?: { code?: string };
  }>(`/api/passenger-app/payment-methods/${facts.paymentMethodId}`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${ctx.accessToken}`,
      accept: "application/json",
    },
  });
  expect(unsettledDeleteResp.status).toBe(409);
  expect(unsettledDeleteResp.body?.error?.code).toBe("pending_payment_block");
  facts.unsettledDeleteBlocked409 = true;
  outcome.unsettledCardDeleteBlocked409 = true;
}

/** Completes the trip once, which makes the product charge the card once. */
async function completeTripAndCapture(
  flow: StageFlow,
  outcome: Outcome,
): Promise<ObservedCaptureOutcome> {
  const { calls, ctx, expect } = flow;
  const orderId = flow.facts.productOrderId;
  // 4. Complete the driver task for this product order (NT$85 / 8500 minor units).
  // This writes ops.driver_completion_outbox ('multi_taxi_certificate') and triggers:
  // - CertificateSupportService.writeCompletedTrip(event)
  // - PaymentChargeService.onTripCompleted(event) -> EcpayPaymentProvider.capture (/Merchant/CreatePaymentWithCardID)
  const callsBeforeCapture = calls.length;
  const capturesBefore = ctx.observedCaptures.length;
  const completedTrip = await ctx.completeProductOrder(
    orderId!,
    CHARGE_AMOUNT_MINOR,
  );
  const callsAfterCapture = calls.length;
  const matchingCaptures = ctx.observedCaptures
    .slice(capturesBefore)
    .filter((entry) => entry.idempotencyKey === `pax:capture:${orderId}`);
  expect(matchingCaptures).toHaveLength(1);
  const observedCapture = matchingCaptures[0]!;
  outcome.outboxStatus = completedTrip.outboxStatus;
  outcome.outboxAttempts = completedTrip.outboxAttempts;
  expect(completedTrip.outboxStatus).toBe("delivered");
  expect(callsAfterCapture - callsBeforeCapture).toBe(1);
  return observedCapture;
}

/**
 * Delivers the same trip-completed event again and asks for the charge again.
 * Returns how many ECPay calls that caused.
 */
async function replayTripCompletion(flow: StageFlow): Promise<number> {
  const { calls, ctx } = flow;
  const orderId = flow.facts.productOrderId;
  const ecpayCallsBeforeReplay = calls.length;
  const outboxPayload = await ctx.pg.pool!.query<{
    payload: {
      event: Parameters<typeof ctx.pg.chargeService.onTripCompleted>[0];
    };
  }>(
    `SELECT payload FROM ops.driver_completion_outbox
     WHERE order_id = $1 AND effect_type = 'multi_taxi_certificate'`,
    [orderId],
  );
  await ctx.pg.chargeService.onTripCompleted(
    outboxPayload.rows[0]!.payload.event,
  );
  await ctx.pg.chargeService.processOrder(orderId!);
  return calls.length - ecpayCallsBeforeReplay;
}

/** Checks a captured ride: both ledgers, replay, ride detail and receipt. */
async function verifyCapturedRide(
  flow: StageFlow,
  outcome: Outcome,
  observedResult: ObservedCaptureOutcome,
  expectedReadbackCount: number,
): Promise<void> {
  const { ctx, expect, facts, redactor } = flow;
  const orderId = facts.productOrderId;
  expect(observedResult.status).toBe("completed");
  expect(observedResult.errorCode).toBeNull();

  // 5. Inspect dual ledger (passenger.payment_charge_records + billing.multi_taxi_passenger_payments)
  const dbAfterCapture = await ctx.inspectDatabaseState(
    orderId,
    facts.paymentMethodId,
  );
  expect(dbAfterCapture.chargeRecords).toHaveLength(1);
  expect(dbAfterCapture.billingPayments).toHaveLength(1);
  const chargeRow = dbAfterCapture.chargeRecords[0]!;
  const billingRow = dbAfterCapture.billingPayments[0]!;
  facts.productPaymentId = chargeRow.payment_id;

  expect(chargeRow.order_id).toBe(orderId);
  expect(chargeRow.payment_id).toBe(`pax-payment:${orderId}`);
  expect(chargeRow.drts_passenger_id).toBe(ctx.passengerId);
  expect(chargeRow.payment_method_id).toBe(facts.paymentMethodId);
  expect(chargeRow.status).toBe("captured");
  expect(chargeRow.attempt_count).toBe(1);
  expect(chargeRow.amount_minor).toBe(CHARGE_AMOUNT_MINOR);
  expect(chargeRow.currency).toBe("TWD");
  expect(chargeRow.provider_capture_ref).toBeTruthy();

  expect(billingRow.order_id).toBe(orderId);
  expect(billingRow.payment_id).toBe(chargeRow.payment_id);
  expect(billingRow.status).toBe("captured");
  expect(billingRow.amount_minor).toBe(CHARGE_AMOUNT_MINOR);
  expect(billingRow.currency).toBe("TWD");
  expect(chargeRow.currency).toBe(billingRow.currency);
  expect(billingRow.provider_payment_ref).toBe(chargeRow.provider_capture_ref);

  const [captureMtn, ...captureTradeRest] = (
    chargeRow.provider_capture_ref ?? ""
  ).split(":");
  const captureTradeNo = captureTradeRest.join(":");
  redactor.add(captureMtn);
  redactor.add(captureTradeNo);
  redactor.add(chargeRow.provider_capture_ref);

  const captureJournal = dbAfterCapture.idempotencyKeys.find(
    (row) =>
      row.operation === "capture" &&
      row.idempotency_key === `pax:capture:${orderId}`,
  );
  expect(captureJournal?.outcome).toBe("completed");

  // 6. Capture idempotency: re-running onTripCompleted and processOrder must make 0 extra ECPay calls and keep 1 ledger entry with attempt_count = 1
  expect(await replayTripCompletion(flow)).toBe(0);

  const dbAfterCaptureReplay = await ctx.inspectDatabaseState(
    orderId,
    facts.paymentMethodId,
  );
  expect(dbAfterCaptureReplay.chargeRecords).toHaveLength(1);
  expect(dbAfterCaptureReplay.billingPayments).toHaveLength(1);
  for (const row of [
    dbAfterCaptureReplay.chargeRecords[0]!,
    dbAfterCaptureReplay.billingPayments[0]!,
  ]) {
    expect(row.order_id).toBe(orderId);
    expect(row.payment_id).toBe(facts.productPaymentId);
    expect(row.status).toBe("captured");
  }
  const chargeRowAfterReplay = dbAfterCaptureReplay.chargeRecords[0]!;
  expect(chargeRowAfterReplay.attempt_count).toBe(1);
  expect(chargeRowAfterReplay.readback_count).toBe(expectedReadbackCount);
  expect(chargeRowAfterReplay.next_operation).toBeNull();
  facts.captureIdempotencyVerified = true;
  facts.ledgerSingleEntryVerified = true;
  facts.captureCompleted = true;

  // 7. Verify passenger ride detail & electronic receipt via mounted controllers
  const getRideResp = await ctx.requestJson<{
    data?: {
      ride?: {
        order?: { order_id?: string; status?: string };
        payment?: {
          status?: string;
          amount?: { amount_minor?: number; currency?: string } | null;
        };
      };
    };
  }>(`/api/passenger-app/rides/${orderId}`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${ctx.accessToken}`,
      accept: "application/json",
    },
  });
  expect(getRideResp.status).toBe(200);
  expect(getRideResp.body?.data?.ride?.order?.order_id).toBe(orderId);
  expect(getRideResp.body?.data?.ride?.payment?.status).toBe("captured");
  expect(getRideResp.body?.data?.ride?.payment?.amount?.amount_minor).toBe(
    CHARGE_AMOUNT_MINOR,
  );

  const downloadsResp = await ctx.requestJson<{
    data?: {
      order_id?: string;
      html_url?: string;
      pdf_url?: string;
    };
  }>(`/api/passenger-app/rides/${orderId}/receipt/downloads`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${ctx.accessToken}`,
      accept: "application/json",
    },
  });
  expect(downloadsResp.status).toBe(200);
  const downloads = downloadsResp.body?.data;
  expect(downloads?.order_id).toBe(orderId);
  expect(downloads?.html_url).toBe(
    `/api/passenger-app/rides/${orderId}/receipt/artifacts/html`,
  );
  expect(downloads?.pdf_url).toBe(
    `/api/passenger-app/rides/${orderId}/receipt/artifacts/pdf`,
  );

  const htmlArtifact = await ctx.requestRaw(downloads!.html_url!, {
    method: "GET",
    headers: {
      authorization: `Bearer ${ctx.accessToken}`,
    },
  });
  expect(htmlArtifact.status).toBe(200);
  expect(htmlArtifact.text).toContain("VISA ••••2222");
  expect(htmlArtifact.text).toContain("DRTS Stage 測試合作車隊（非正式）");

  const pdfArtifact = await ctx.requestRaw(downloads!.pdf_url!, {
    method: "GET",
    headers: {
      authorization: `Bearer ${ctx.accessToken}`,
    },
  });
  expect(pdfArtifact.status).toBe(200);
  expect(pdfArtifact.buffer.subarray(0, 8).toString("utf8")).toBe("%PDF-1.7");
  facts.receiptVerified = true;

  outcome.paymentId = facts.productPaymentId;
  outcome.status = chargeRow.status;
  outcome.amountTwd = CHARGE_AMOUNT_TWD;
  outcome.amountMinor = CHARGE_AMOUNT_MINOR;
  outcome.attemptCount = chargeRow.attempt_count;
  outcome.need3D = 0;
  outcome.merchantTradeNo_sha12 = digest12(captureMtn ?? "");
  outcome.tradeNo_sha12 = digest12(captureTradeNo);
  outcome.providerCaptureRef_sha12 = digest12(chargeRow.provider_capture_ref!);
  outcome.billingLedgerMatchesChargeRecord = true;
  outcome.captureReplayZeroExtraEcpayCalls = true;
  outcome.receiptHtmlContainsMaskedCard = true;
  outcome.receiptPdfHeader = "%PDF-1.7";

  flow.sections.productOrder = {
    orderId,
    paymentId: facts.productPaymentId,
    paymentMethodId: facts.paymentMethodId,
    currency: chargeRow.currency,
    sameOrderAndPaymentLinked:
      chargeRow.order_id === orderId &&
      billingRow.order_id === orderId &&
      chargeRow.payment_id === `pax-payment:${orderId}` &&
      billingRow.payment_id === `pax-payment:${orderId}`,
    chargeRecordStatus: chargeRow.status,
    chargeRecordAttemptCount: chargeRow.attempt_count,
    chargeRecordAmountMinor: chargeRow.amount_minor,
    billingLedgerStatus: billingRow.status,
    billingLedgerAmountMinor: billingRow.amount_minor,
    chargeRecordsRowCount: dbAfterCaptureReplay.chargeRecords.length,
    billingPaymentsRowCount: dbAfterCaptureReplay.billingPayments.length,
    providerCaptureRef_sha12: digest12(chargeRow.provider_capture_ref!),
    providerCaptureRefMatchesBillingRef:
      chargeRow.provider_capture_ref === billingRow.provider_payment_ref,
    captureIdempotencyKey: `pax:capture:${orderId}`,
    captureIdempotencyOutcome: captureJournal?.outcome ?? null,
    captureReplayZeroExtraPspCalls: true,
    receiptDownloadsHttpStatus: downloadsResp.status,
    receiptHtmlHttpStatus: htmlArtifact.status,
    receiptHtmlPaymentMethodDisplay: "VISA ••••2222",
    receiptPdfHttpStatus: pdfArtifact.status,
    receiptPdfMagicHeader: "%PDF-1.7",
  };
  flow.sections.paymentOutcome = {
    status: observedResult.status,
    errorCode: observedResult.errorCode,
    readbackCount: chargeRowAfterReplay.readback_count,
    nextOperation: chargeRowAfterReplay.next_operation,
  };
}

/** Step 08 when ECPay's answer reaches the product and says it charged. */
export async function captureCompletedRide(flow: StageFlow): Promise<void> {
  await flow.recorder.step("08_capture_with_card_id", async (outcome) => {
    await bookProductRide(flow, outcome);
    const observedCapture = await completeTripAndCapture(flow, outcome);
    await verifyCapturedRide(flow, outcome, observedCapture, 0);
  });
}

/** Step 09: refunds the ride through the product's own refund endpoint. */
export async function refundCapturedRide(flow: StageFlow): Promise<void> {
  const { ctx, facts, recorder, redactor, taskId } = flow;
  await recorder.step("09_refund_attempt", async (outcome) => {
    const refundResp = await ctx.requestJson<{
      data?: {
        order_id?: string;
        payment_id?: string;
        status?: string;
        provider_refund_ref?: string;
      };
      error?: {
        code?: string;
        message?: string;
      };
    }>(`/api/passenger-app/platform/rides/${facts.productOrderId}/refund`, {
      method: "POST",
      headers: {
        ...PLATFORM_BILLING_HEADERS,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        reason: `${taskId} stage refund check`,
      }),
    });

    facts.refundControllerStatus = refundResp.status;
    outcome.controllerEndpoint =
      "POST /api/passenger-app/platform/rides/:orderId/refund";
    outcome.controllerHttpStatus = refundResp.status;

    const dbAfterRefund = await ctx.inspectDatabaseState(
      facts.productOrderId,
      facts.paymentMethodId,
    );
    const chargeRow = dbAfterRefund.chargeRecords[0]!;
    const billingRow = dbAfterRefund.billingPayments[0]!;
    const refundJournal = dbAfterRefund.idempotencyKeys.find(
      (row) =>
        row.operation === "refund" && row.entity_id === facts.productOrderId,
    );
    facts.refundIdempotencyKey = refundJournal?.idempotency_key ?? null;
    facts.refundRecordStatus = chargeRow.status;

    if (chargeRow.provider_refund_ref) {
      redactor.add(chargeRow.provider_refund_ref);
    }
    outcome.refundIdempotencyKey = facts.refundIdempotencyKey;
    outcome.providerRefundRef_sha12 = chargeRow.provider_refund_ref
      ? digest12(chargeRow.provider_refund_ref)
      : null;
    outcome.refundReplayHttpStatus = null;

    if (refundResp.status === 201) {
      // If Stage completes the refund (e.g., via void/cancel on an unclosed trade),
      // also verify refund idempotency replay via the controller.
      const replayRefund = await ctx.requestJson<{
        data?: { status?: string };
      }>(`/api/passenger-app/platform/rides/${facts.productOrderId}/refund`, {
        method: "POST",
        headers: {
          ...PLATFORM_BILLING_HEADERS,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          reason: `${taskId} stage refund check`,
        }),
      });
      outcome.refundReplayHttpStatus = replayRefund.status;
    }

    outcome.dbChargeStatusAfterRefund = chargeRow.status;
    outcome.dbBillingStatusAfterRefund = billingRow.status;
    outcome.dbRefundJournalOutcome = refundJournal?.outcome ?? null;
    outcome.errorCode = refundResp.body?.error?.code ?? null;
    facts.refundRecorded = true;
  });
}

/** Step 10: removes the card through the product, or directly if it cannot. */
export async function unbindStageCard(flow: StageFlow): Promise<void> {
  const { ctx, directProvider, expect, facts, recorder } = flow;
  await recorder.step("10_unbind_stage_card", async (outcome) => {
    if (facts.paymentMethodId) {
      const deleteResp = await ctx.requestJson<{
        data?: { success?: boolean; removed?: boolean };
      }>(`/api/passenger-app/payment-methods/${facts.paymentMethodId}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${ctx.accessToken}`,
          accept: "application/json",
        },
      });
      outcome.controllerEndpoint =
        "DELETE /api/passenger-app/payment-methods/:id";
      outcome.controllerHttpStatus = deleteResp.status;
      const deletedOk =
        deleteResp.body?.data?.success === true ||
        deleteResp.body?.data?.removed === true;
      outcome.controllerRemoved = deletedOk;

      if (deleteResp.status === 200 && deletedOk) {
        facts.unbound = true;
        facts.unboundViaController = true;
        const dbAfterDelete = await ctx.inspectDatabaseState(
          facts.productOrderId,
          facts.paymentMethodId,
        );
        const removedTokenRow = dbAfterDelete.pspTokens[0];
        outcome.dbTokenStatus = removedTokenRow?.status ?? null;
        outcome.dbTokenEnvelopeCleared =
          removedTokenRow?.token_envelope === null;
        outcome.orderHistoryPreserved =
          dbAfterDelete.bookingHistories.length === 1;
        outcome.ledgerHistoryPreserved =
          dbAfterDelete.chargeRecords.length === 1 &&
          dbAfterDelete.billingPayments.length === 1;
        expect(removedTokenRow?.status).toBe("removed");
        expect(removedTokenRow?.token_envelope).toBeNull();
      }
    }

    if (!facts.unbound && facts.bindCardId) {
      facts.unbound = await directProvider.unbind(facts.bindCardId, {
        passengerId: ctx.passengerId,
      });
      outcome.fallbackDirectUnbind = facts.unbound;
    }
    outcome.unbound = facts.unbound;
    if (facts.bindCardId) outcome.bindCardId_sha12 = digest12(facts.bindCardId);
    if (!facts.unbound)
      throw new Error("delete_member_bind_card_not_confirmed");
  });
}

export function refundSection(flow: StageFlow): Record<string, Scalar> {
  const { calls, facts } = flow;
  const refundCalls = calls.filter((c) => c.step === "09_refund_attempt");
  const doActionCalls = refundCalls.filter((c) =>
    c.endpoint.endsWith("/Credit/DoAction"),
  );
  const queryTradeCall = refundCalls.find((c) =>
    c.endpoint.endsWith("/CreditDetail/QueryTrade"),
  );
  return {
    controllerEndpoint:
      "POST /api/passenger-app/platform/rides/:orderId/refund",
    refundIdempotencyKey: facts.refundIdempotencyKey,
    controllerHttpStatus: facts.refundControllerStatus,
    postRefundDbStatus: facts.refundRecordStatus,
    queryTradeHttp: queryTradeCall?.httpStatus ?? null,
    queryTradeRtnCode: queryTradeCall?.rtnCode ?? null,
    queryTradeCloseStatus:
      (queryTradeCall?.fields.closeStatus as string | null) ?? null,
    queryTradeTradeStatus:
      (queryTradeCall?.fields.tradeStatus as string | null) ?? null,
    doActionAttempted: doActionCalls.length > 0,
    doActionHttp: doActionCalls.at(-1)?.httpStatus ?? null,
    doActionRtnCode: doActionCalls.at(-1)?.rtnCode ?? null,
    classification: !facts.refundRecorded
      ? "not_attempted"
      : facts.refundRecordStatus === "refunded"
        ? "stage_refund_succeeded_via_product_controller"
        : "stage_refund_not_supported_or_unconfirmed_in_stage — actual Stage result preserved; full CloseStatus/DoAction refund branches covered in simulated unit/PG suites",
    simulatedCoverage:
      "tests/unit/pax-payment-core-20261009/ecpay-payment-provider.test.ts (QueryTrade CloseStatus -> DoAction R/N -> R+N fallback) & tests/unit/pax-payment-core-20261009/refund-workflow.test.ts + tests/unit/pax-qa-20261009/payment.postgres.test.ts (PaymentRefundService idempotency, unknown readback, and billing.multi_taxi_passenger_payments state transitions)",
  };
}

const REMOVE_CARD_AT_ECPAY_STEP = "07c_remove_card_at_ecpay";
const VOID_AT_ECPAY_STEP = "09b_void_charge_at_ecpay";

/** Runs the product's own capture worker until it plans nothing more. */
async function runProductReadbackSchedule(flow: StageFlow) {
  const { ctx, facts } = flow;
  const charge = async () => {
    const state = await ctx.inspectDatabaseState(facts.productOrderId);
    return state.chargeRecords[0]!;
  };
  const worker = new PaymentChargeWorker(ctx.pg.charges, ctx.pg.chargeService);
  worker.onApplicationBootstrap();
  try {
    const deadline = Date.now() + 90_000;
    while ((await charge()).next_operation !== null && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 250));
  } finally {
    await worker.onModuleDestroy();
  }
  return charge();
}

/** Records a ride whose charge did not complete, exactly as stored. */
async function recordUncapturedRide(
  flow: StageFlow,
  outcome: Outcome,
  observedResult: ObservedCaptureOutcome,
): Promise<void> {
  const { ctx, expect, facts, scenarioTransport } = flow;
  const orderId = facts.productOrderId;
  const extraEcpayCalls = await replayTripCompletion(flow);
  const state = await ctx.inspectDatabaseState(orderId, facts.paymentMethodId);
  expect(state.chargeRecords).toHaveLength(1);
  expect(state.billingPayments).toHaveLength(1);
  const chargeRow = state.chargeRecords[0]!;
  const billingRow = state.billingPayments[0]!;
  facts.productPaymentId = chargeRow.payment_id;
  const captureJournal = state.idempotencyKeys.find(
    (row) => row.idempotency_key === `pax:capture:${orderId}`,
  );
  const headers = {
    authorization: `Bearer ${ctx.accessToken}`,
    accept: "application/json",
  };
  const ride = await ctx.requestJson<{
    data?: { ride?: { payment?: { status?: string } } };
  }>(`/api/passenger-app/rides/${orderId}`, { headers });
  const downloads = await ctx.requestRaw(
    `/api/passenger-app/rides/${orderId}/receipt/downloads`,
    { headers },
  );
  const sent = scenarioTransport?.captureRequests[0];
  const captureRef = chargeRow.provider_capture_ref;

  outcome.orderId = orderId;
  outcome.paymentId = chargeRow.payment_id;
  outcome.status = chargeRow.status;
  outcome.amountTwd = CHARGE_AMOUNT_TWD;
  outcome.amountMinor = chargeRow.amount_minor;
  outcome.attemptCount = chargeRow.attempt_count;
  outcome.need3D = sent?.need3D ?? null;
  outcome.merchantTradeNo_sha12 = sent?.merchantTradeNo_sha12 ?? null;
  outcome.tradeNo_sha12 = null;
  outcome.providerCaptureRef_sha12 = captureRef ? digest12(captureRef) : null;
  outcome.ledgerErrorCode = chargeRow.last_error;
  outcome.passengerPaymentStatus =
    ride.body?.data?.ride?.payment?.status ?? null;
  outcome.receiptDownloadsHttpStatus = downloads.status;
  outcome.completionReplayExtraEcpayCalls = extraEcpayCalls;

  flow.sections.productOrder = {
    orderId,
    paymentId: chargeRow.payment_id,
    paymentMethodId: facts.paymentMethodId,
    currency: chargeRow.currency,
    sameOrderAndPaymentLinked:
      chargeRow.order_id === orderId &&
      billingRow.order_id === orderId &&
      chargeRow.payment_id === billingRow.payment_id,
    chargeRecordStatus: chargeRow.status,
    chargeRecordAttemptCount: chargeRow.attempt_count,
    chargeRecordAmountMinor: chargeRow.amount_minor,
    billingLedgerStatus: billingRow.status,
    billingLedgerAmountMinor: billingRow.amount_minor,
    chargeRecordsRowCount: state.chargeRecords.length,
    billingPaymentsRowCount: state.billingPayments.length,
    captureIdempotencyKey: captureJournal?.idempotency_key ?? null,
    captureIdempotencyOutcome: captureJournal?.outcome ?? null,
    receiptDownloadsHttpStatus: downloads.status,
  };
  flow.sections.paymentOutcome = {
    status: observedResult.status,
    errorCode: observedResult.errorCode ?? chargeRow.last_error,
    readbackCount: chargeRow.readback_count,
    nextOperation: chargeRow.next_operation,
  };
  flow.sections.callbackDelivery.captureReplayZeroExtraPspCalls =
    extraEcpayCalls === 0;
}

/**
 * Declined: ECPay has no test card that binds and then refuses a charge, so the
 * bound card is removed at ECPay after booking. The refusal therefore means the
 * card is no longer valid there, not that an issuer declined it.
 */
async function runDeclinedCapture(flow: StageFlow): Promise<void> {
  const { ctx, directProvider, expect, facts, recorder } = flow;
  await recorder.step("07b_book_product_ride", (outcome) =>
    bookProductRide(flow, outcome),
  );
  await recorder.step(REMOVE_CARD_AT_ECPAY_STEP, async (outcome) => {
    outcome.invokedBy = "test_direct_call";
    outcome.reason =
      "make ECPay refuse the next charge of this card; not an issuer decline";
    outcome.confirmed = await directProvider.unbind(facts.bindCardId!, {
      passengerId: ctx.passengerId,
    });
    const call = flow.testInitiatedCalls.at(-1);
    outcome.endpoint = call?.endpoint ?? null;
    outcome.httpStatus = call?.httpStatus ?? null;
    outcome.rtnCode = call?.rtnCode ?? null;
    outcome.rtnMsg = call?.rtnMsg ?? null;
    expect(outcome.confirmed).toBe(true);
    expect(outcome.rtnCode).toBe(1);
  });
  await recorder.step(
    "08_capture_with_card_id",
    async (outcome) => {
      const observed = await completeTripAndCapture(flow, outcome);
      if (observed.status === "completed")
        throw new Error("capture_completed_although_card_was_removed");
      await recordUncapturedRide(flow, outcome, observed);
      return observed;
    },
    (observed) =>
      `capture_${observed.status}:${observed.errorCode ?? "no_error_code"}`,
  );
}

/** Timeout: ECPay answers the charge, the test drops the answer, the product
 * then has to find out by itself on its own schedule. */
async function runTimedOutCapture(flow: StageFlow): Promise<void> {
  const { ctx, expect } = flow;
  await flow.recorder.step(
    "08_capture_with_card_id",
    async (outcome) => {
      await bookProductRide(flow, outcome);
      const observed = await completeTripAndCapture(flow, outcome);
      outcome.captureResponseDiscardedByTest =
        flow.scenarioTransport?.fault()?.requestDelivered ?? false;
      outcome.captureResultSeenByProduct = observed.status;
      expect(outcome.captureResponseDiscardedByTest).toBe(true);
      expect(observed.status).toBe("unknown");

      const charge = await runProductReadbackSchedule(flow);
      const readback = ctx.observedReadbacks.at(-1);
      outcome.readbackCount = charge.readback_count;
      if (charge.status === "captured" && readback) {
        await verifyCapturedRide(
          flow,
          outcome,
          readback,
          ctx.observedReadbacks.length,
        );
        return "captured";
      }
      await recordUncapturedRide(flow, outcome, readback ?? observed);
      return charge.status;
    },
    (status) =>
      status === "captured" ? null : `capture_not_resolved:${status}`,
  );
}

/** Sends ECPay's signed result again to both endpoints, then the trip event. */
async function replayDuplicateCallbacks(
  flow: StageFlow,
): Promise<Record<string, Scalar>> {
  const { calls, ctx, expect, facts, recorder } = flow;
  return recorder.step("08b_duplicate_callback_replay", async (outcome) => {
    const originalDigest = digest12(facts.orderResultBody!);
    const sentDigests = new Set<string>();
    const deliver = (endpoint: string, accept: string) => {
      const body = facts.orderResultBody!;
      sentDigests.add(digest12(body));
      return ctx.requestRaw(
        `/api/passenger-app/payment-methods/ecpay/${endpoint}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept,
          },
          body,
        },
      );
    };
    const callsBefore = calls.length;
    const before = await ctx.inspectDatabaseState();
    let orderResultReplays = 0;
    let callbackReplays = 0;
    let tripCompletedEventReplays = 0;
    let completionExtraCalls = 0;
    for (let round = 0; round < 2; round += 1) {
      const orderResult = await deliver("order-result", "application/json");
      expect(orderResult.status).toBe(200);
      expect(orderResult.text).toContain(facts.paymentMethodId!);
      orderResultReplays += 1;
      const callback = await deliver("callback", "text/plain");
      expect(callback.status).toBe(200);
      expect(callback.text).toBe("1|OK");
      callbackReplays += 1;
      completionExtraCalls += await replayTripCompletion(flow);
      tripCompletedEventReplays += 1;
    }
    const after = await ctx.inspectDatabaseState();
    outcome.signedBody_sha12 = originalDigest;
    outcome.sameSignedBody =
      sentDigests.size === 1 && sentDigests.has(originalDigest);
    outcome.orderResultReplays = orderResultReplays;
    outcome.callbackReplays = callbackReplays;
    outcome.tripCompletedEventReplays = tripCompletedEventReplays;
    outcome.completionExtraEcpayCalls = completionExtraCalls;
    outcome.extraEcpayCalls = calls.length - callsBefore;
    outcome.databaseRowsUnchanged =
      JSON.stringify(after) === JSON.stringify(before);
    outcome.boundCardRowCount = after.pspTokens.length;
    outcome.chargeRecordRowCount = after.chargeRecords.length;
    outcome.billingPaymentRowCount = after.billingPayments.length;
    expect(outcome.extraEcpayCalls).toBe(0);
    expect(outcome.databaseRowsUnchanged).toBe(true);
    return outcome;
  });
}

/**
 * Gives back the money and removes the card, whatever happened before. Every
 * part runs even if an earlier one fails; nothing here throws.
 */
async function cleanUpStageScenario(
  flow: StageFlow,
): Promise<ScenarioCleanupRecord> {
  const { ctx, directProvider, facts, recorder, redactor } = flow;
  const errors: string[] = [];
  const attempt = async (what: string, body: () => Promise<void>) => {
    try {
      await body();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      errors.push(`${what}:${redactor.text(reason)}`);
    }
  };
  let capturedAmount: ScenarioCleanupRecord["capturedAmount"] =
    "nothing_captured";
  let returnedInStep: string | null = null;

  await attempt("refund", async () => {
    const trade = flow.scenarioTransport?.authorizedTrade() ?? null;
    if (trade) capturedAmount = "not_returned";
    const state = facts.productOrderId
      ? await ctx.inspectDatabaseState(facts.productOrderId)
      : null;
    if (state?.chargeRecords[0]?.status === "captured") {
      capturedAmount = "not_returned";
      await refundCapturedRide(flow);
      if (facts.refundRecordStatus !== "refunded")
        throw new Error(`refund_not_confirmed:${facts.refundRecordStatus}`);
      capturedAmount = "returned";
      returnedInStep = "09_refund_attempt";
      return;
    }
    recorder.skipped(
      "09_refund_attempt",
      trade
        ? "the product does not know about this charge, so it cannot refund it"
        : "ECPay did not charge the card in this run",
    );
    if (!trade) return;
    await recorder.step(VOID_AT_ECPAY_STEP, async (outcome) => {
      outcome.invokedBy = "test_direct_call";
      const voided = await directProvider.refund({
        idempotencyKey: `pax:refund:${facts.productOrderId}`,
        captureRef: `${trade.merchantTradeNo}:${trade.tradeNo}`,
        amountMinor: CHARGE_AMOUNT_MINOR,
        currency: "TWD",
      });
      outcome.status = voided.status;
      if (voided.status !== "completed")
        throw new Error(`void_not_confirmed:${voided.status}`);
    });
    capturedAmount = "returned";
    returnedInStep = VOID_AT_ECPAY_STEP;
  });

  const removedBeforehand = recorder.steps.some(
    (step) =>
      step.name === REMOVE_CARD_AT_ECPAY_STEP && step.status === "passed",
  );
  if (removedBeforehand) {
    recorder.skipped(
      "10_unbind_stage_card",
      `card already removed at ECPay in ${REMOVE_CARD_AT_ECPAY_STEP}`,
    );
  } else if (facts.paymentMethodId || facts.bindCardId) {
    await attempt("unbind", () => unbindStageCard(flow));
  } else {
    recorder.skipped(
      "10_unbind_stage_card",
      "no BindCardID was issued in this run",
    );
  }
  const removed = removedBeforehand || facts.unbound === true;
  const issued = facts.paymentMethodId !== null || facts.bindCardId !== null;
  return {
    cardBinding: removed ? "removed" : issued ? "not_removed" : "never_bound",
    cardRemovedBy: !removed
      ? null
      : facts.unboundViaController
        ? "product_controller"
        : "test_direct_call",
    cardRemovedInStep: !removed
      ? null
      : removedBeforehand
        ? REMOVE_CARD_AT_ECPAY_STEP
        : "10_unbind_stage_card",
    bindingAuthorizationCancelled:
      stepOutcome(flow, "06b_cancel_binding_authorization").rtnCode === 1,
    capturedAmount,
    capturedAmountReturnedInStep: returnedInStep,
    errors,
  };
}

function stepOutcome(flow: StageFlow, name: string): Outcome {
  return flow.recorder.steps.find((step) => step.name === name)?.outcome ?? {};
}

/** Copies what the steps and the database recorded; it derives no result. */
function buildScenarioReceipt(
  flow: StageFlow,
  scenario: StageScenario,
  recorded: {
    startedAt: string;
    database: ProductOrderDatabaseInspection;
    duplicateDelivery: Record<string, Scalar> | null;
    cleanup: ScenarioCleanupRecord;
  },
): StageScenarioReceipt {
  const { calls, facts, sections, settings } = flow;
  const { cleanup, database } = recorded;
  const threeD = stepOutcome(flow, "06_three_d_verification");
  const boundCard = stepOutcome(flow, "07_bound_card_masked");
  const captureStep = stepOutcome(flow, "08_capture_with_card_id");
  const removal = stepOutcome(flow, REMOVE_CARD_AT_ECPAY_STEP);
  const orderId = facts.productOrderId;
  const charge = database.chargeRecords[0];
  const billing = database.billingPayments[0];
  const captureJournal = database.idempotencyKeys.find(
    (row) => row.idempotency_key === `pax:capture:${orderId}`,
  );
  const captureCall = calls.find((call) =>
    call.endpoint.endsWith("/Merchant/CreatePaymentWithCardID"),
  );
  const { status: resultStatus } = sections.paymentOutcome;
  const timeoutResolution =
    scenario !== "timeout" || resultStatus === undefined
      ? null
      : facts.captureCompleted
        ? "resolved_captured_via_readback"
        : resultStatus === "failed"
          ? "resolved_failed_via_readback"
          : "unresolved_readback_pending";

  return {
    schema: EVIDENCE_SCHEMA,
    taskId: "SR-LIVE-FINANCE-001-DEV-4",
    scenario,
    timeoutResolution,
    candidateSha: settings.candidateSha,
    runUrl: settings.runUrl,
    runId: settings.runId,
    runAttempt: settings.runAttempt,
    startedAt: recorded.startedAt,
    finishedAt: new Date().toISOString(),
    environment: flow.environment,
    capturePolicy: flow.ctx.capturePolicy,
    callbackDelivery: {
      ...sections.callbackDelivery,
      verifiedByProductController: facts.callbackVerifiedByController,
      diagDecryptOk: threeD.diag_decrypt_ok ?? null,
      diagMerchantIdMatches: threeD.diag_merchantId_matches ?? null,
      merchantMemberIdMatches: threeD.merchantMemberId_matches ?? null,
      bindingCallbackReplayIdempotent:
        boundCard.bindingCallbackReplayIdempotent ?? null,
      pspTokensRowCountAfterReplay:
        boundCard.pspTokensRowCountAfterReplay ?? null,
      captureReplayZeroExtraPspCalls:
        sections.callbackDelivery.captureReplayZeroExtraPspCalls ??
        captureStep.captureReplayZeroExtraEcpayCalls ??
        null,
    },
    productOrder: {
      ...sections.productOrder,
      cardLast4: boundCard.card_last4 ?? null,
      amountMinor: charge?.amount_minor ?? null,
      amountTwd: captureStep.amountTwd ?? null,
    },
    paymentOutcome: {
      ...sections.paymentOutcome,
      attemptCount: captureStep.attemptCount ?? null,
      merchantTradeNo_sha12: captureStep.merchantTradeNo_sha12 ?? null,
      tradeNo_sha12: captureStep.tradeNo_sha12 ?? null,
      providerCaptureRef_sha12: captureStep.providerCaptureRef_sha12 ?? null,
    },
    dualLedger:
      charge && billing
        ? {
            chargeRecord: {
              orderId: charge.order_id,
              paymentId: charge.payment_id,
              status: charge.status,
              amountMinor: charge.amount_minor,
              rowCount: database.chargeRecords.length,
              providerCaptureRef_sha12: charge.provider_capture_ref
                ? digest12(charge.provider_capture_ref)
                : null,
              idempotencyKey: captureJournal?.idempotency_key ?? null,
              idempotencyOutcome: captureJournal?.outcome ?? null,
            },
            billingPayment: {
              orderId: billing.order_id,
              paymentId: billing.payment_id,
              status: billing.status,
              amountMinor: billing.amount_minor,
              rowCount: database.billingPayments.length,
              providerPaymentRef_sha12: billing.provider_payment_ref
                ? digest12(billing.provider_payment_ref)
                : null,
            },
            electronicReceipt: {
              orderId: charge.order_id,
              verified: facts.receiptVerified,
              receiptHtmlContainsMaskedCard:
                captureStep.receiptHtmlContainsMaskedCard ?? null,
              receiptPdfMagicHeader: captureStep.receiptPdfHeader ?? null,
            },
          }
        : null,
    refund: facts.refundRecorded
      ? refundSection(flow)
      : { classification: "not_attempted" },
    decline:
      scenario === "declined"
        ? {
            cause: "card_binding_removed_at_ecpay_before_capture",
            isIssuerDecline: false,
            explanation:
              "這張卡在扣款前已由測試直接向綠界解除綁定，因此這是卡片失效造成的拒絕，不是發卡行拒絕。The test removed this card at ECPay before the charge, so the refusal comes from an invalid card, not from an issuer.",
            officialDeclineMethod: "none_documented_for_a_bound_card",
            officialReferences:
              "https://developers.ecpay.com.tw/35542/ https://developers.ecpay.com.tw/35608/ https://developers.ecpay.com.tw/35630/",
            referencesCheckedOn: "2026-12-25",
            cardRemovalConfirmed: removal.rtnCode === 1,
            cardRemovalRtnCode: removal.rtnCode ?? null,
            providerRtnCode: captureCall?.rtnCode ?? null,
            providerRtnMsg: captureCall?.rtnMsg ?? null,
            ledgerErrorCode: charge?.last_error ?? null,
          }
        : null,
    faultInjection: flow.scenarioTransport?.fault() ?? null,
    duplicateDelivery: recorded.duplicateDelivery,
    captureRequests: flow.scenarioTransport?.captureRequests ?? [],
    steps: flow.recorder.steps,
    calls,
    testInitiatedCalls: flow.testInitiatedCalls,
    screenshots: flow.screenshots,
    productFindings: flow.productFindings,
    cleanup,
    acceptance: {
      bind_completed:
        facts.bindCardId !== null && facts.paymentMethodId !== null,
      three_d_performed: facts.threeDPerformed,
      callback_verified_by_product_controller:
        facts.callbackVerifiedByController,
      binding_idempotency_verified: facts.bindingIdempotencyVerified,
      same_product_order_created: orderId !== null,
      booking_idempotency_verified: facts.bookingIdempotencyVerified,
      unsettled_card_delete_blocked_409: facts.unsettledDeleteBlocked409,
      capture_completed: facts.captureCompleted,
      ...(facts.captureCompleted
        ? {
            capture_idempotency_verified: facts.captureIdempotencyVerified,
            dual_ledger_single_entry_verified: facts.ledgerSingleEntryVerified,
          }
        : {}),
      electronic_receipt_verified: facts.receiptVerified,
      refund_recorded: facts.refundRecorded,
      ...(cleanup.cardRemovedInStep === REMOVE_CARD_AT_ECPAY_STEP
        ? {}
        : {
            stage_card_unbound: facts.unbound,
            stage_card_unbound_via_product_controller:
              facts.unboundViaController,
          }),
    },
    missingFields: [],
    scenarioFailures: [],
  };
}

/**
 * Runs one scenario from binding to cleanup and closes the flow. It does not
 * throw for a failed scenario: the caller writes the receipt first, then fails.
 */
export async function runStageScenario(
  flow: StageFlow,
  scenario: StageScenario,
  bindCard: () => Promise<void>,
): Promise<{ receipt: StageScenarioReceipt; flowError: string | null }> {
  const startedAt = new Date().toISOString();
  let flowError: string | null = null;
  let duplicateDelivery: Record<string, Scalar> | null = null;
  try {
    await bindCard();
    await verifyBoundCard(flow);
    if (scenario === "declined") await runDeclinedCapture(flow);
    else if (scenario === "timeout") await runTimedOutCapture(flow);
    else {
      await captureCompletedRide(flow);
      duplicateDelivery = await replayDuplicateCallbacks(flow);
    }
  } catch (err) {
    flowError = err instanceof Error ? err.message : String(err);
  }
  const cleanup = await cleanUpStageScenario(flow);
  const database = await flow.ctx.inspectDatabaseState(
    flow.facts.productOrderId,
    flow.facts.paymentMethodId,
  );
  await flow.ctx.close().catch((err: unknown) => {
    cleanup.errors.push(
      `close:${flow.redactor.text(err instanceof Error ? err.message : err)}`,
    );
  });
  const receipt = buildScenarioReceipt(flow, scenario, {
    startedAt,
    database,
    duplicateDelivery,
    cleanup,
  });
  return { receipt, flowError };
}
