import { describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db/database.service";
import { PaymentRefundRepository } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.repository";
import { PaymentRefundService } from "../../../apps/api/src/modules/passenger-app/payment/payment-refund.service";
import { FakePaymentProvider } from "../../../apps/api/src/modules/passenger-app/payment/fake-payment-provider";
const SID = "vs-refund-1";
const ORDER = "00000000-0000-4000-8000-000000000041";

/** Synthetic row replies at the PG boundary only; production
 * PaymentRefundRepository/Session + PaymentRefundService + the real fake PSP
 * execute. Adapted from the admin full-refund fixture
 * (tests/unit/pax-payment-core-20261009/refund-workflow.test.ts) for the
 * voice `executeVoicePolicyRefund` command path (no RequestIdentity/body).
 */
async function fixture() {
  const provider = new FakePaymentProvider({ DRTS_ENV: "test" });
  const capture = await provider.capture({
    idempotencyKey: `pax:capture:${ORDER}`,
    token: `synthetic_token_${"a".repeat(64)}`,
    amountMinor: 5000,
    currency: "TWD",
  });
  if (capture.status !== "completed")
    throw new Error("synthetic_capture_setup_failed");
  const OWNER = "synthetic_voice_refund_owner";
  type Row = Record<string, unknown>;
  const charge: Row = {
    order_id: ORDER,
    payment_id: `pax-payment:${ORDER}`,
    drts_passenger_id: OWNER,
    payment_method_id: "method-1",
    idempotency_key: `pax:capture:${ORDER}`,
    amount_minor: 5000,
    currency: "TWD",
    status: "captured",
    attempt_count: 1,
    readback_count: 0,
    next_operation: null,
    retry_at: null,
    operation_id: null,
    provider_capture_ref: capture.providerRef,
    provider: "fake",
    method_status: "removed",
    token_envelope: null,
  };
  const billing: Row = {
    status: "captured",
    amount_minor: 5000,
    currency: "TWD",
    attempt_count: 1,
    provider_payment_ref: capture.providerRef,
  };
  const journal: Row = {
    operation: "refund",
    drts_passenger_id: OWNER,
    entity_id: ORDER,
    outcome: "pending",
  };
  const captureJournal: Row = {
    operation: "capture",
    drts_passenger_id: OWNER,
    entity_id: ORDER,
    outcome: "completed",
  };
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  let journalExists = false;
  const client = {
    query: vi.fn(async (sql: string, raw?: readonly unknown[]) => {
      const params = raw ?? [];
      calls.push({ sql, params });
      let rows: Row[] = [];
      let rowCount = 1;
      if (sql.includes("pg_try_advisory_lock")) rows = [{ locked: true }];
      else if (sql.includes("pg_advisory_unlock")) rows = [{ unlocked: true }];
      else if (sql.startsWith("SELECT status FROM passenger.accounts"))
        rows = [{ status: "active" }];
      else if (sql.startsWith("SELECT c.*"))
        rows = [
          {
            ...charge,
            billing_status: billing.status,
            billing_amount: billing.amount_minor,
            billing_currency: billing.currency,
            billing_attempts: billing.attempt_count,
            payment_method_token_ref: "method-1",
            provider_payment_ref: billing.provider_payment_ref,
            booking_owner: OWNER,
            capture_journal_operation: captureJournal.operation,
            capture_journal_owner: captureJournal.drts_passenger_id,
            capture_journal_entity: captureJournal.entity_id,
            capture_journal_outcome: captureJournal.outcome,
          },
        ];
      else if (sql.startsWith("SELECT refund_idempotency_key"))
        rows = [
          {
            ...charge,
            refund_journal_operation: journal.operation,
            refund_journal_owner: journal.drts_passenger_id,
            refund_journal_entity: journal.entity_id,
            refund_journal_outcome: journal.outcome,
          },
        ];
      else if (sql.includes("INSERT INTO passenger.payment_idempotency_keys")) {
        rowCount = journalExists ? 0 : 1;
        journalExists = true;
      } else if (sql.startsWith("SELECT operation,drts_passenger_id"))
        rows = [journal];
      else if (
        sql.startsWith(
          "UPDATE passenger.payment_charge_records SET refund_idempotency_key",
        )
      )
        Object.assign(charge, {
          refund_idempotency_key: params[1],
          refund_reason: charge.refund_reason ?? params[2],
          refund_actor_id: charge.refund_actor_id ?? params[3],
          refund_status: "unknown",
          refund_operation_id: params[4],
        });
      else if (
        sql.startsWith(
          "UPDATE passenger.payment_idempotency_keys SET outcome='unknown'",
        )
      )
        journal.outcome = "unknown";
      else if (
        sql.startsWith(
          "UPDATE passenger.payment_charge_records SET refund_status",
        )
      )
        Object.assign(charge, {
          refund_status: params[2],
          provider_refund_ref: params[3],
          refund_operation_id: null,
          status: params[2] === "completed" ? "refunded" : charge.status,
        });
      else if (
        sql.startsWith(
          "UPDATE billing.multi_taxi_passenger_payments SET status='refunded'",
        )
      )
        billing.status = "refunded";
      else if (
        sql.startsWith(
          "UPDATE passenger.payment_idempotency_keys SET outcome=$2",
        )
      )
        Object.assign(journal, { outcome: params[1], error_code: params[2] });
      return { rows, rowCount };
    }),
    release: vi.fn(),
  };
  const repository = new PaymentRefundRepository({
    connect: vi.fn().mockResolvedValue(client),
  } as unknown as DatabaseService);
  const runtime = { provider, cipher: null };
  const service = new PaymentRefundService(repository, runtime);
  return {
    provider,
    charge,
    billing,
    journal,
    captureJournal,
    calls,
    client,
    exec: (
      overrides: Partial<{
        grantRef: string;
        reason: string;
        policyAutoMaxMinor: number;
      }> = {},
    ) =>
      service.executeVoicePolicyRefund({
        voiceSessionId: SID,
        grantRef: "voice-grant-1",
        orderId: ORDER,
        reason: "司機未到",
        policyAutoMaxMinor: 5000,
        ...overrides,
      }),
  };
}

describe("PaymentRefundService.evaluateVoiceRefundEligibility", () => {
  function makeRepo(session: Record<string, unknown>) {
    return {
      withRefundOrder: vi.fn(
        async (_id: string, work: (s: unknown) => unknown) => work(session),
      ),
    };
  }

  it("is ineligible when no captured passenger payment exists", async () => {
    const service = new PaymentRefundService(
      makeRepo({
        load: vi.fn(async () => null),
        loadRefund: vi.fn(async () => null),
      }) as never,
      { provider: { available: true, name: "fake" } } as never,
    );
    const result = await service.evaluateVoiceRefundEligibility({
      orderId: ORDER,
    });
    expect(result).toMatchObject({
      eligibility: "ineligible",
      refundableAmountMinor: null,
    });
  });

  it("is ineligible when already refunded, with no amount exposed as refundable", async () => {
    const service = new PaymentRefundService(
      makeRepo({
        load: vi.fn(async () => ({ status: "refunded", amountMinor: 5000 })),
        loadRefund: vi.fn(async () => ({ state: "completed" })),
      }) as never,
      { provider: { available: true, name: "fake" } } as never,
    );
    const result = await service.evaluateVoiceRefundEligibility({
      orderId: ORDER,
    });
    expect(result).toMatchObject({
      eligibility: "ineligible",
      refundableAmountMinor: 0,
    });
  });

  it("is ineligible when the requested amount exceeds the captured amount", async () => {
    const service = new PaymentRefundService(
      makeRepo({
        load: vi.fn(async () => ({
          status: "captured",
          amountMinor: 5000,
          provider: "fake",
        })),
        loadRefund: vi.fn(async () => null),
      }) as never,
      { provider: { available: true, name: "fake" } } as never,
    );
    const result = await service.evaluateVoiceRefundEligibility({
      orderId: ORDER,
      requestedAmountMinor: 9999,
    });
    expect(result.eligibility).toBe("ineligible");
  });

  it("requires review for a partial refund regardless of policy max (full-refund PSP path only)", async () => {
    const service = new PaymentRefundService(
      makeRepo({
        load: vi.fn(async () => ({
          status: "captured",
          amountMinor: 5000,
          provider: "fake",
        })),
        loadRefund: vi.fn(async () => null),
      }) as never,
      { provider: { available: true, name: "fake" } } as never,
    );
    const result = await service.evaluateVoiceRefundEligibility({
      orderId: ORDER,
      requestedAmountMinor: 2000,
      policyAutoMaxMinor: 999_999,
    });
    expect(result.eligibility).toBe("review_required");
  });

  it("is eligible_auto only for a full refund within policy max and an available matching provider", async () => {
    const service = new PaymentRefundService(
      makeRepo({
        load: vi.fn(async () => ({
          status: "captured",
          amountMinor: 5000,
          provider: "fake",
        })),
        loadRefund: vi.fn(async () => null),
      }) as never,
      { provider: { available: true, name: "fake" } } as never,
    );
    const result = await service.evaluateVoiceRefundEligibility({
      orderId: ORDER,
      policyAutoMaxMinor: 5000,
    });
    expect(result).toMatchObject({
      eligibility: "eligible_auto",
      refundableAmountMinor: 5000,
    });
  });

  it.each([
    { policyAutoMaxMinor: 0, label: "no policy configured" },
    { policyAutoMaxMinor: 100, label: "amount exceeds policy max" },
  ])("requires review when $label", async ({ policyAutoMaxMinor }) => {
    const service = new PaymentRefundService(
      makeRepo({
        load: vi.fn(async () => ({
          status: "captured",
          amountMinor: 5000,
          provider: "fake",
        })),
        loadRefund: vi.fn(async () => null),
      }) as never,
      { provider: { available: true, name: "fake" } } as never,
    );
    const result = await service.evaluateVoiceRefundEligibility({
      orderId: ORDER,
      policyAutoMaxMinor,
    });
    expect(result.eligibility).toBe("review_required");
  });

  it("requires review when the original provider is currently unavailable", async () => {
    const service = new PaymentRefundService(
      makeRepo({
        load: vi.fn(async () => ({
          status: "captured",
          amountMinor: 5000,
          provider: "fake",
        })),
        loadRefund: vi.fn(async () => null),
      }) as never,
      { provider: { available: false, name: "fake" } } as never,
    );
    const result = await service.evaluateVoiceRefundEligibility({
      orderId: ORDER,
      policyAutoMaxMinor: 5000,
    });
    expect(result.eligibility).toBe("review_required");
  });
});

describe("PaymentRefundService.executeVoicePolicyRefund (VA-B10/VA-R04/VA-S01)", () => {
  it("never requires or accepts a RequestIdentity/platform_admin -- the signature is voice-session/grant-scoped only", async () => {
    const f = await fixture();
    const response = await f.exec();
    expect(response).toEqual({
      success: true,
      refundId: `pax:refund:${ORDER}`,
      amountMinor: 5000,
    });
  });

  it.each([
    { grantRef: "", label: "empty grant" },
    { grantRef: "call-bound:vs-refund-1", label: "synthetic call-bound grant" },
    { reason: "", label: "empty reason" },
    { policyAutoMaxMinor: 0, label: "no policy configured" },
    { policyAutoMaxMinor: -1, label: "negative policy" },
  ])(
    "rejects $label with REFUND_NOT_ELIGIBLE before touching persistence or PSP",
    async (overrides) => {
      const f = await fixture();
      const refund = vi.spyOn(f.provider, "refund");
      await expect(f.exec(overrides)).rejects.toMatchObject({
        code: "REFUND_NOT_ELIGIBLE",
      });
      expect(refund).not.toHaveBeenCalled();
      expect(f.client.query).not.toHaveBeenCalled();
    },
  );

  it("rejects when the captured amount exceeds the authoritative policy max, after re-reading the live charge", async () => {
    const f = await fixture();
    const refund = vi.spyOn(f.provider, "refund");
    await expect(f.exec({ policyAutoMaxMinor: 4999 })).rejects.toMatchObject({
      code: "REFUND_NOT_ELIGIBLE",
    });
    expect(refund).not.toHaveBeenCalled();
    expect(f.charge.status).toBe("captured");
  });

  it("simulates only the PSP boundary: commits the refund claim before calling the fake PSP, writes receipts only after success", async () => {
    const f = await fixture();
    const original = f.provider.refund.bind(f.provider);
    const refund = vi
      .spyOn(f.provider, "refund")
      .mockImplementation(async (command) => {
        expect(f.calls.at(-1)?.sql).toBe("COMMIT");
        expect(f.charge.refund_status).toBe("unknown");
        return original(command);
      });
    const response = await f.exec();
    expect(refund).toHaveBeenCalledWith({
      idempotencyKey: `pax:refund:${ORDER}`,
      captureRef: f.charge.provider_capture_ref,
      amountMinor: 5000,
      currency: "TWD",
    });
    expect(response).toMatchObject({ success: true, amountMinor: 5000 });
    expect(f.charge.status).toBe("refunded");
    // Duplicate command: same voice-session grant/reason replays the durable
    // outcome via readback, never a second PSP money movement.
    await expect(f.exec()).resolves.toEqual(response);
    expect(refund).toHaveBeenCalledOnce();
  });

  it("VA-R04: a PSP reply that never completes stays pending across retries (never falsely failed/succeeded)", async () => {
    const f = await fixture();
    const refund = vi
      .spyOn(f.provider, "refund")
      .mockResolvedValue({ status: "unknown" } as never);
    await expect(f.exec()).rejects.toMatchObject({
      code: "payment_processing_pending",
    });
    await expect(f.exec()).rejects.toMatchObject({
      code: "payment_processing_pending",
    });
    expect(f.charge.status).toBe("captured");
    expect(f.charge.refund_status).toBe("unknown");
    expect(refund).toHaveBeenCalledOnce();
  });

  it("VA-R04: API timeout where the transaction actually succeeded is reconciled via readback on the SAME idempotency key, never a new one", async () => {
    const f = await fixture();
    const original = f.provider.refund.bind(f.provider);
    const refund = vi
      .spyOn(f.provider, "refund")
      .mockImplementation(async (command) => {
        await original(command);
        throw new Error("synthetic_private_psp_timeout");
      });
    const read = vi.spyOn(f.provider, "readRefund");
    await expect(f.exec()).rejects.toMatchObject({
      code: "payment_processing_pending",
    });
    expect(f.charge.status).toBe("captured");
    await expect(f.exec()).resolves.toMatchObject({ success: true });
    expect(refund).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledExactlyOnceWith(`pax:refund:${ORDER}`);
  });

  it("a different reason cannot replay or alter an in-flight/terminal voice refund claim", async () => {
    const f = await fixture();
    await f.exec();
    await expect(f.exec({ reason: "乘客取消" })).rejects.toMatchObject({
      code: "invalid_state",
    });
    expect(f.charge.refund_reason).toBe("司機未到");
  });

  it("refuses when the original provider is unavailable or no longer matches, without any PSP call", async () => {
    const f = await fixture();
    f.charge.provider = "synthetic_other_psp";
    const refund = vi.spyOn(f.provider, "refund");
    await expect(f.exec()).rejects.toMatchObject({
      code: "payment_provider_unavailable",
    });
    expect(refund).not.toHaveBeenCalled();
  });

  it.each(["failed", "authorized", "refunded"])(
    "%s payment status is not eligible for a voice policy refund",
    async (status) => {
      const f = await fixture();
      f.charge.status = status;
      f.billing.status = status;
      // Keep the capture journal consistent with the synthetic status so
      // `load()`'s own cross-check does not fire first; this test is about
      // executeVoicePolicyRefund's own REFUND_NOT_ELIGIBLE gate.
      f.captureJournal.outcome =
        status === "refunded"
          ? "completed"
          : status === "authorized"
            ? "pending"
            : "failed";
      const refund = vi.spyOn(f.provider, "refund");
      await expect(f.exec()).rejects.toMatchObject({
        code: "REFUND_NOT_ELIGIBLE",
      });
      expect(refund).not.toHaveBeenCalled();
    },
  );

  it("a definitively failed PSP reply remains captured with no invented retry", async () => {
    const f = await fixture();
    vi.spyOn(f.provider, "refund").mockResolvedValue({
      status: "failed",
      error: "card_declined",
      retryable: false,
    } as never);
    await expect(f.exec()).rejects.toMatchObject({
      code: "payment_refund_failed",
    });
    expect(f.charge.status).toBe("captured");
    expect(f.charge.refund_status).toBe("failed");
  });
});
