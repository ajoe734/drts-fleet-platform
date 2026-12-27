import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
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
import type { INestApplication } from "../../../apps/api/node_modules/@nestjs/common";
import { BootstrapAuthGuard } from "../../../apps/api/src/common/auth/bootstrap-auth.guard";
import { IdempotencyService } from "../../../apps/api/src/common/idempotency";
import { SnakeCaseExceptionFilter } from "../../../apps/api/src/common/snake-case.exception-filter";
import { SnakeCaseInterceptor } from "../../../apps/api/src/common/snake-case.interceptor";
import { AuditLogRepository } from "../../../apps/api/src/modules/audit-notification/audit-log.repository";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { BillingSettlementController } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.controller";
import { BillingSettlementRepository } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.repository";
import { BillingSettlementService } from "../../../apps/api/src/modules/billing-settlement/billing-settlement.service";
import { PassengerCoreManualPaymentRecoveryPort } from "../../../apps/api/src/modules/billing-settlement/payment-recovery.port";
import type { PaymentCapturePolicy } from "../../../apps/api/src/modules/passenger-app/payment/payment-capture.policy";
import { PaymentChargeService } from "../../../apps/api/src/modules/passenger-app/payment/payment-charge.service";
import {
  hostedPaymentEnabled,
  PaymentPostgresHarness,
  platformIdentity,
} from "../pax-qa-20261009/payment-postgres-harness";

// Every payment below is produced by the production completion, capture,
// readback and refund writers on a database built by every production
// migration, then read and recovered through the mounted controller and guard.
// Simulated: the PSP answers. The capture policies are test values, not
// approved settings. No case writes billing.*.available_actions.
const requireApi = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
requireApi("reflect-metadata");
const { Module } = requireApi(
  "@nestjs/common",
) as typeof import("../../../apps/api/node_modules/@nestjs/common");
const { NestFactory, Reflector } = requireApi(
  "@nestjs/core",
) as typeof import("../../../apps/api/node_modules/@nestjs/core");

const HOUR = 3_600_000;
/** Money moves at once; every follow-up is an hour away, so it stays pending. */
const testPolicy: PaymentCapturePolicy = {
  retryDelaysMs: [HOUR],
  retryDefinitiveDeclines: true,
  unknownReadbackDelaysMs: [HOUR],
};
/** The deployment default: no approved policy, so nothing captures or reads. */
const CAPTURE_OFF = null;

const POLICY_NOT_APPROVED = "payment_recapture_policy_not_approved";
const STATUS_NOT_ELIGIBLE = "payment_recovery_status_not_eligible";
const OUTCOME_CHECK_PENDING = "payment_recovery_outcome_check_pending";
const AUTOMATIC_CAPTURE_PENDING = "payment_recovery_automatic_capture_pending";
const WRITE_REQUIRED = "payment_recovery_write_authority_required";

const retryCapture = {
  action: "retry_capture",
  enabled: false,
  disabled_reason_code: POLICY_NOT_APPROVED,
  risk_level: "medium",
};
const manualRecovery = {
  action: "begin_manual_recovery",
  enabled: true,
  risk_level: "medium",
};
const manualRecoveryDisabled = (reason: string) => ({
  ...manualRecovery,
  enabled: false,
  disabled_reason_code: reason,
});

describe.skipIf(!hostedPaymentEnabled)(
  "Ops payment recovery actions production PostgreSQL",
  { timeout: 20000 },
  () => {
    const h = new PaymentPostgresHarness();
    let app: INestApplication | undefined;
    let origin: string;
    let charges: PaymentChargeService;

    beforeAll(() => h.open(), 240000);
    beforeEach(() => h.reset(), 30000);
    afterEach(async () => {
      try {
        await app?.close();
      } finally {
        app = undefined;
        vi.unstubAllEnvs();
      }
    }, 30000);
    afterAll(() => h.close(), 30000);

    /** Serve the case database, as a deployment with this capture setting. */
    async function serve(policy: PaymentCapturePolicy | null) {
      await app?.close();
      vi.stubEnv("APP_ENV", "test");
      charges = new PaymentChargeService(h.charges, h.runtime, policy);
      const service = new BillingSettlementService(
        new AuditNotificationService(new AuditLogRepository(h.database)),
        new BillingSettlementRepository(h.database),
        undefined,
        new PassengerCoreManualPaymentRecoveryPort(charges),
      );
      // Root Vitest's esbuild does not emit constructor metadata. These are the
      // actual production constructor types, not alternate controller methods.
      Reflect.defineMetadata(
        "design:paramtypes",
        [BillingSettlementService, IdempotencyService],
        BillingSettlementController,
      );
      @Module({
        controllers: [BillingSettlementController],
        providers: [{ provide: BillingSettlementService, useValue: service }],
      })
      class PaymentExceptionHttpModule {}
      app = await NestFactory.create(PaymentExceptionHttpModule, {
        logger: false,
        abortOnError: false,
      });
      app.setGlobalPrefix("api");
      app.useGlobalGuards(new BootstrapAuthGuard(new Reflector()));
      app.useGlobalInterceptors(new SnakeCaseInterceptor());
      app.useGlobalFilters(new SnakeCaseExceptionFilter());
      await app.listen(0, "127.0.0.1");
      origin = await app.getUrl();
    }

    async function request(
      method: "GET" | "POST",
      path: string,
      scopes: string,
      key?: string,
    ) {
      const response = await fetch(`${origin}/api/payment-exceptions/${path}`, {
        method,
        headers: {
          "x-realm": "platform",
          "x-actor-type": "platform_admin",
          "x-actor-id": "qa-finance-ops",
          "x-role-families": "platform",
          "x-scopes": scopes,
          ...(key ? { "idempotency-key": key } : {}),
        },
        signal: AbortSignal.timeout(10000),
      });
      return { status: response.status, json: await response.json() };
    }
    const read = async (
      orderId: string,
      scopes = "billing:read,billing:write",
    ) => {
      const response = await request("GET", orderId, scopes);
      expect(response.status).toBe(200);
      return response.json.data;
    };
    const execute = (
      orderId: string,
      action: "retry-capture" | "begin-manual-recovery",
      key: string = randomUUID(),
      scopes = "billing:read,billing:write",
    ) => request("POST", `${orderId}/actions/${action}`, scopes, key);

    // Readbacks use the harness pool, never the connection that wrote. `*_tx`
    // is the PostgreSQL transaction that produced the visible row version.
    async function ledger(orderId: string) {
      const result = await h.pool!.query(
        `SELECT to_jsonb(c) AS charge,to_jsonb(p) AS billing,to_jsonb(k) AS journal,
                c.xmin::text AS charge_tx,p.xmin::text AS billing_tx
         FROM passenger.payment_charge_records c
         JOIN billing.multi_taxi_passenger_payments p ON p.payment_id=c.payment_id
         JOIN passenger.payment_idempotency_keys k ON k.idempotency_key=c.idempotency_key
         WHERE c.order_id=$1`,
        [orderId],
      );
      expect(result.rows).toHaveLength(1);
      return result.rows[0];
    }
    async function commands(orderId: string) {
      const result = await h.pool!.query(
        `SELECT action,state,actor_id,idempotency_key,action_receipt
         FROM billing.multi_taxi_payment_recovery_commands WHERE order_id=$1`,
        [orderId],
      );
      return result.rows;
    }
    async function recoveryAudits(paymentId: string) {
      const result = await h.pool!.query(
        `SELECT audit_id,actor_ref,action_name,old_value,new_value
         FROM admin.audit_logs
         WHERE resource_id=$1 AND action_name <> 'read_multi_taxi_payment_exception'`,
        [paymentId],
      );
      return result.rows;
    }
    const pspCalls = () =>
      [
        h.provider.capture,
        h.provider.readCapture,
        h.provider.refund,
        h.provider.readRefund,
      ].map((method) => method.mock.calls.length);

    /** One completed trip through the production completion listener. */
    async function completeTrip() {
      const { event } = await h.obligation();
      await charges.onTripCompleted(event);
      return event.orderId;
    }

    it("a failed charge that nothing will process offers manual recovery, never another capture", async () => {
      await serve(CAPTURE_OFF);
      const orderId = await completeTrip();
      expect(await ledger(orderId)).toMatchObject({
        charge: { status: "failed", attempt_count: 0 },
        billing: { status: "failed", available_actions: [] },
      });

      const view = await read(orderId);
      expect(view.status).toBe("failed");
      expect(view.available_actions).toEqual([retryCapture, manualRecovery]);
      expect(pspCalls()).toEqual([0, 0, 0, 0]);
    });

    it("a billing:write operator moves both ledgers once, with one audit and one receipt that a repeated key replays", async () => {
      await serve(CAPTURE_OFF);
      const orderId = await completeTrip();
      const paymentId = `pax-payment:${orderId}`;
      const key = randomUUID();

      const first = await execute(orderId, "begin-manual-recovery", key);
      expect(first).toMatchObject({
        status: 201,
        json: {
          data: {
            action_id: key,
            resource_type: "multi_taxi_payment_exception",
            resource_id: paymentId,
            status: "accepted",
          },
        },
      });
      const after = await ledger(orderId);
      expect(after).toMatchObject({
        charge: {
          status: "manual_recovery",
          attempt_count: 0,
          next_operation: null,
          operation_id: null,
        },
        billing: { status: "manual_recovery", attempt_count: 0 },
      });
      expect(after.charge_tx).toBe(after.billing_tx);

      const replay = await execute(orderId, "begin-manual-recovery", key);
      expect(replay.status).toBe(201);
      expect(replay.json.data).toEqual(first.json.data);
      expect(await ledger(orderId)).toEqual(after);
      expect(await commands(orderId)).toEqual([
        expect.objectContaining({
          action: "begin_manual_recovery",
          state: "accepted",
          actor_id: "qa-finance-ops",
          idempotency_key: key,
          action_receipt: expect.objectContaining({
            auditId: first.json.data.audit_id,
          }),
        }),
      ]);
      await vi.waitFor(async () =>
        expect(await recoveryAudits(paymentId)).toEqual([
          expect.objectContaining({
            audit_id: first.json.data.audit_id,
            actor_ref: "qa-finance-ops",
            action_name: "begin_manual_recovery",
            old_value: expect.objectContaining({ status: "failed" }),
            new_value: expect.objectContaining({
              paymentStatus: "manual_recovery",
            }),
          }),
        ]),
      );
      expect(pspCalls()).toEqual([0, 0, 0, 0]);

      // Nothing is left to do automatically, and no one can start it twice.
      expect((await read(orderId)).available_actions).toEqual([
        retryCapture,
        manualRecoveryDisabled(STATUS_NOT_ELIGIBLE),
      ]);
      expect(await execute(orderId, "begin-manual-recovery")).toMatchObject({
        status: 409,
        json: { error: { code: STATUS_NOT_ELIGIBLE } },
      });
      expect(await ledger(orderId)).toEqual(after);
      expect(await commands(orderId)).toHaveLength(1);
    });

    it("parallel requests with one key change the ledgers once", async () => {
      await serve(CAPTURE_OFF);
      const orderId = await completeTrip();
      const paymentId = `pax-payment:${orderId}`;
      const key = randomUUID();
      const responses = await Promise.all(
        Array.from({ length: 4 }, () =>
          execute(orderId, "begin-manual-recovery", key),
        ),
      );
      // A loser sees either the stored receipt or a command still in progress.
      const accepted = responses.filter((response) => response.status === 201);
      expect(accepted.length).toBeGreaterThan(0);
      for (const response of responses) {
        if (response.status === 201)
          expect(response.json.data).toEqual(accepted[0]!.json.data);
        else
          expect(response).toMatchObject({
            status: 409,
            json: { error: { code: "PAYMENT_RECOVERY_IN_PROGRESS" } },
          });
      }
      const replay = await execute(orderId, "begin-manual-recovery", key);
      expect(replay.json.data).toEqual(accepted[0]!.json.data);
      expect(await commands(orderId)).toHaveLength(1);
      await vi.waitFor(async () =>
        expect(await recoveryAudits(paymentId)).toHaveLength(1),
      );
      expect(await ledger(orderId)).toMatchObject({
        charge: { status: "manual_recovery" },
        billing: { status: "manual_recovery" },
      });
    });

    it("an unknown result the system will still query blocks manual recovery, so a real capture is not lost", async () => {
      await serve(testPolicy);
      h.provider.capture.mockResolvedValueOnce({ status: "unknown" });
      const orderId = await completeTrip();
      const before = await ledger(orderId);
      expect(before).toMatchObject({
        charge: {
          status: "failed",
          attempt_count: 1,
          next_operation: "readback",
          last_error_code: "unknown",
        },
      });

      expect((await read(orderId)).available_actions).toEqual([
        retryCapture,
        manualRecoveryDisabled(OUTCOME_CHECK_PENDING),
      ]);
      expect(await execute(orderId, "begin-manual-recovery")).toMatchObject({
        status: 409,
        json: { error: { code: OUTCOME_CHECK_PENDING } },
      });
      expect(await ledger(orderId)).toEqual(before);
      expect(await commands(orderId)).toEqual([]);

      // The PSP had taken the money: the scheduled readback records it.
      await charges.processOrder(orderId, new Date(Date.now() + 2 * HOUR));
      expect(pspCalls()).toEqual([1, 1, 0, 0]);
      expect(await ledger(orderId)).toMatchObject({
        charge: { status: "captured" },
        billing: { status: "captured" },
      });
    });

    it("an unknown result can move to manual recovery once automatic capture is off and nobody will query it", async () => {
      await serve(testPolicy);
      h.provider.capture.mockResolvedValueOnce({ status: "unknown" });
      const orderId = await completeTrip();
      expect(await ledger(orderId)).toMatchObject({
        charge: { status: "failed", next_operation: "readback" },
      });

      await serve(CAPTURE_OFF);
      expect((await read(orderId)).available_actions).toEqual([
        retryCapture,
        manualRecovery,
      ]);
      expect(await execute(orderId, "begin-manual-recovery")).toMatchObject({
        status: 201,
        json: { data: { status: "accepted" } },
      });
      expect(await ledger(orderId)).toMatchObject({
        charge: {
          status: "manual_recovery",
          attempt_count: 1,
          next_operation: null,
          last_error_code: "unknown",
        },
        billing: { status: "manual_recovery", attempt_count: 1 },
        journal: { outcome: "unknown" },
      });
      expect(pspCalls()).toEqual([1, 0, 0, 0]);
    });

    it("a scheduled automatic capture keeps manual recovery disabled until it has run", async () => {
      await serve(testPolicy);
      h.provider.capture.mockResolvedValueOnce({
        status: "failed",
        error: "unavailable",
        retryable: true,
      });
      const orderId = await completeTrip();
      const before = await ledger(orderId);
      expect(before).toMatchObject({
        charge: { status: "failed", next_operation: "capture" },
      });
      expect((await read(orderId)).available_actions).toEqual([
        retryCapture,
        manualRecoveryDisabled(AUTOMATIC_CAPTURE_PENDING),
      ]);
      expect(await execute(orderId, "begin-manual-recovery")).toMatchObject({
        status: 409,
        json: { error: { code: AUTOMATIC_CAPTURE_PENDING } },
      });
      expect(await ledger(orderId)).toEqual(before);
      expect(await commands(orderId)).toEqual([]);
    });

    it.each(["captured", "refunded", "manual_recovery", "failed"] as const)(
      "a %s payment refuses recapture through the API without contacting the PSP",
      async (status) => {
        await serve(testPolicy);
        if (status === "manual_recovery")
          h.provider.capture.mockResolvedValueOnce({
            status: "failed",
            error: "invalid_method",
            retryable: false,
          });
        if (status === "failed")
          h.provider.capture.mockResolvedValueOnce({ status: "unknown" });
        const orderId = await completeTrip();
        if (status === "refunded")
          await h.refundService.refund(platformIdentity(), orderId, {
            reason: "synthetic full refund",
          });
        const before = await ledger(orderId);
        expect(before).toMatchObject({
          charge: { status },
          billing: { status },
        });
        const calls = pspCalls();

        expect((await read(orderId)).available_actions).toEqual([
          retryCapture,
          manualRecoveryDisabled(
            status === "failed" ? OUTCOME_CHECK_PENDING : STATUS_NOT_ELIGIBLE,
          ),
        ]);
        expect(await execute(orderId, "retry-capture")).toMatchObject({
          status: 409,
          json: { error: { code: POLICY_NOT_APPROVED } },
        });
        expect(await execute(orderId, "begin-manual-recovery")).toMatchObject({
          status: 409,
        });
        expect(pspCalls()).toEqual(calls);
        expect(await ledger(orderId)).toEqual(before);
        expect(await commands(orderId)).toEqual([]);
      },
    );

    it("a read-only operator sees the reason and cannot execute", async () => {
      await serve(CAPTURE_OFF);
      const orderId = await completeTrip();
      const before = await ledger(orderId);
      expect((await read(orderId, "billing:read")).available_actions).toEqual([
        retryCapture,
        manualRecoveryDisabled(WRITE_REQUIRED),
      ]);
      expect(
        await execute(
          orderId,
          "begin-manual-recovery",
          randomUUID(),
          "billing:read",
        ),
      ).toMatchObject({
        status: 403,
        json: { error: { code: "AUTH_SCOPE_DENIED" } },
      });
      expect(await ledger(orderId)).toEqual(before);
      expect(await commands(orderId)).toEqual([]);
      expect(await recoveryAudits(`pax-payment:${orderId}`)).toEqual([]);
    });

    it("a payment outside the passenger ledger has no automatic work and can move to manual recovery", async () => {
      // No product code creates these rows today; the recovery writer still
      // supports them, so only this case inserts its dependency row directly.
      await serve(testPolicy);
      const orderId = "legacy-guest-order";
      await h.pool!.query(
        `INSERT INTO billing.multi_taxi_passenger_payments
           (payment_id,order_id,status,amount_minor,currency)
         VALUES ('legacy-guest-payment',$1,'failed',35500,'TWD')`,
        [orderId],
      );
      expect((await read(orderId)).available_actions).toEqual([
        retryCapture,
        manualRecovery,
      ]);
      expect(await execute(orderId, "begin-manual-recovery")).toMatchObject({
        status: 201,
        json: { data: { status: "accepted" } },
      });
      expect(await read(orderId)).toMatchObject({
        status: "manual_recovery",
        recovery_state: "accepted",
        last_recovery_action: "begin_manual_recovery",
      });
      expect(pspCalls()).toEqual([0, 0, 0, 0]);
    });
  },
);
