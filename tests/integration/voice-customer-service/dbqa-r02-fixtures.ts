/** Fresh database for the voice -> CRM / passenger payment paths. The smaller
 * pre-V0147 DBQA cutover fixture deliberately does not install those domains. */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import type { Pool } from "pg";
import { expect } from "vitest";
import { VoiceCapabilityGuard } from "../../../apps/api/src/common/auth/voice-capability.guard";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { MultiTaxiRepository } from "../../../apps/api/src/modules/multi-taxi/multi-taxi.repository";
import { OwnedMobilityRepository } from "../../../apps/api/src/modules/owned-mobility/owned-mobility.repository";
import { PassengerAccountRepository } from "../../../apps/api/src/modules/passenger-app/account/passenger-account.repository";
import { PaymentChargeRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.repository";
import { PaymentChargeService } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import { PaymentMethodRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.repository";
import { PaymentMethodService } from "../../../apps/api/src/modules/passenger-app/payment/payment-method.service";
import { PaymentRefundRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.repository";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import { PaymentTokenCipher } from "../../../apps/api/src/modules/passenger-app/payment/payment-token-cipher";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceToolGatewayService } from "../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service";
import {
  PaymentPostgresHarness,
  SyntheticPaymentProvider,
  syntheticPolicy,
} from "../../unit/pax-qa-20261009/payment-postgres-harness";
import {
  createW7PgHarness,
  DEFAULT_VOICE_CAPABILITY_SCOPES,
  WORKLOAD_IDENTITY,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";

const requireApi = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool: PgPool } = requireApi("pg") as typeof import("pg");
const run = promisify(execFile);

// Use only the shared synthetic trip builder. DBQA owns the pool and schema,
// including on the isolated VM. Never resolve the payment suite's fallback URL.
function payments(pool: Pool) {
  const db = new DatabaseService(pool);
  const provider = new SyntheticPaymentProvider();
  const runtime = {
    provider,
    cipher: new PaymentTokenCipher(
      JSON.stringify({
        activeKeyId: "dbqa",
        keys: { dbqa: Buffer.alloc(32, 42).toString("base64") },
      }),
    ),
  };
  const trips = new PaymentPostgresHarness();
  trips.pool = pool;
  trips.accountStore = new PassengerAccountRepository(db);
  trips.methodService = new PaymentMethodService(
    new PaymentMethodRepository(db),
    runtime,
  );
  trips.owned = new OwnedMobilityRepository(db, new MultiTaxiRepository(db));
  const charges = new PaymentChargeService(
    new PaymentChargeRepository(db),
    runtime,
    syntheticPolicy,
  );
  return {
    provider,
    paymentRefund: new PaymentRefundService(
      new PaymentRefundRepository(db),
      runtime,
    ),
    async capturedTrip() {
      const { event } = await trips.obligation();
      await charges.onTripCompleted(event);
      return event.orderId;
    },
  };
}

type Journey = ReturnType<typeof createJourneyHarness>;
type Session = Awaited<ReturnType<Journey["seedSession"]>>;

export async function withR02Fixtures<T>(
  admin: Pool,
  connectionString: string,
  exercise: (
    journey: Journey,
    payment: ReturnType<typeof payments>,
    callback: W7PgHarness,
  ) => Promise<T>,
) {
  const url = new URL(connectionString);
  const name = `voice_r02_${randomUUID().replaceAll("-", "")}`;
  url.pathname = "/" + name;
  await admin.query(`CREATE DATABASE ${name}`);
  try {
    // Require the native client so db-apply cannot select a Docker fallback.
    await run("psql", ["--version"]);
    await run("bash", ["operations/database/db-apply.sh"], {
      env: { ...process.env, DATABASE_URL: url.toString() },
      timeout: 150_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const pool = new PgPool({
      connectionString: url.toString(),
      options: "-c statement_timeout=15000 -c lock_timeout=5000",
    });
    try {
      await pool.query(
        "UPDATE admin.feature_flags SET enabled=false WHERE flag_key='voice.admissionStopped' AND tenant_id IS NULL",
      );
      const payment = payments(pool);
      const journey = createJourneyHarness({
        pool,
        paymentRefund: payment.paymentRefund,
      });
      try {
        // W7 supplies disposable signing keys, real callback/contact services
        // and a local OTP stub. Its separate DB is dropped by close().
        const callback = await createW7PgHarness(connectionString);
        try {
          return await exercise(journey, payment, callback);
        } finally {
          await callback.close();
        }
      } finally {
        await journey.close();
      }
    } finally {
      await pool.end();
    }
  } finally {
    await admin.query(`DROP DATABASE ${name}`);
  }
}

export function journeyCall(h: Journey, session: Session, w7: W7PgHarness) {
  const { sid, scopeId, callId } = session;
  const issuer = w7.capabilityService;
  const { token } = issuer.issue(WORKLOAD_IDENTITY, {
    voiceSessionId: sid,
    resourceScopeId: scopeId,
    routeProfileVersion: 1,
    leaseEpoch: 1,
    scopes: DEFAULT_VOICE_CAPABILITY_SCOPES,
  });
  const gateway = new VoiceToolGatewayService(
    new VoiceCapabilityGuard(issuer, h.repository),
    h.repository,
    new VoiceBookingAuthorizationService(h.repository, h.orders),
    h.ports,
    {
      headers: { authorization: `Bearer ${token}` },
      deadline: Date.now() + 25_000,
      signal: new AbortController().signal,
    },
  );
  return {
    sid,
    callId,
    pool: h.read(),
    repository: h.repository,
    confirmation: h.confirmation,
    gateway,
  };
}

// Seed only the selected stops, as in the W7 rebooking probe. Qualification,
// preparation, readback and every business mutation go through production code.
export async function bookingArgs(h: Journey, sid: string) {
  const taskRef = randomUUID();
  async function stop(field: "pickup" | "dropoff", lat: number, lng: number) {
    const place = h.place(`Synthetic ${field}`, lat, lng);
    const row = await h.repository.upsertLocationTask({
      voiceSessionId: sid,
      taskRef,
      field,
      locationTaskRef: randomUUID(),
      resolutionState: "operationally_validated",
      currentClues: [],
      rejectedCandidateRefs: [],
      candidates: [],
      selectedCandidateRef: place.selectedCandidateId,
      locationRef: randomUUID(),
      locationKind: "street_address",
      resolvedLocation: place,
      pickupPlan: null,
      operationalStatus: "eligible",
      expiresAt: place.validUntil,
    });
    expect(row?.locationRef).toBeTruthy();
    return row!.locationRef!;
  }
  return {
    task_ref: taskRef,
    pickup_location_ref: await stop("pickup", 25.055, 121.525),
    dropoff_location_ref: await stop("dropoff", 25.0375, 121.5637),
    timing: { mode: "on_demand" as const },
    passenger_count: 1,
    product_preference: "ordinary_taxi" as const,
  };
}

export async function grantAccess(
  h: Journey,
  sid: string,
  orderId: string,
  purpose: "booking_access" | "refund_access",
) {
  return h.repository.createIdentityGrant({
    grantRef: randomUUID(),
    voiceSessionId: sid,
    purpose,
    subjectRef: "synthetic-r02-owner",
    actorRole: "booker",
    contactRef: null,
    maskedDestination: "***0042",
    verifiedMethod: "otp",
    accountVerified: false,
    allowedResourceRefs: [orderId],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
}

export async function refundTrip(
  h: Journey,
  session: Session,
  payment: ReturnType<typeof payments>,
) {
  const orderId = await payment.capturedTrip();
  // The synthetic completed trip needs a scope owner before the real gateway
  // can resolve either grant. The policy applies to this disposable scope only.
  await h.read().query(
    `UPDATE ops.phase1_owned_orders SET record = record || jsonb_build_object(
       'resourceScopeId',$2::text,'tenantId',NULL,'brandId',$3::text,'operatingUnitId',NULL)
     WHERE order_id=$1`,
    [orderId, session.scopeId, session.brandId],
  );
  await h
    .read()
    .query(
      `UPDATE voice.resource_scope SET runtime_mapping=runtime_mapping || '{"voiceAutoRefundMaxMinor":500}'::jsonb WHERE scope_id=$1`,
      [session.scopeId],
    );
  await grantAccess(h, session.sid, orderId, "booking_access");
  const grant = await grantAccess(h, session.sid, orderId, "refund_access");
  return { orderId, grantRef: grant.grantRef };
}
