// The API half: once the operation of a proposal is stored, a yes or an unclear
// answer reads its receipt, and no answer changes it.
// `confirm-repeat-after-commit.integration.test.ts` proves it on PostgreSQL.
import type { TrustedExecutionContext } from "@drts/contracts";
import { describe, expect, it, vi } from "vitest";
import type { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";

const DECISIONS = ["confirm", "unclear", "reject", "correct"] as const;
const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2026-01-01T00:00:00.000Z";
const RECEIPT = {
  operationRef: "op_1",
  taskRef: "task_1",
  effect: "create_booking",
  state: "succeeded",
  resourceRef: "ORD-1",
};

function setup(
  proposal: { status: string; expiresAt?: string; voiceSessionId?: string },
  options: { receipt?: object | null; session?: object } = {},
) {
  const session = {
    voiceSessionId: "vs_1",
    callId: "call_1",
    dialogState: "confirming",
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 2,
    conversationMode: "active",
    ...options.session,
  };
  const row = {
    proposalId: "id_1",
    proposalRef: "prop_1",
    voiceSessionId: "vs_1",
    intentId: "intent_1",
    taskRef: "task_1",
    operationRef: "op_1",
    effect: "create_booking",
    confirmationPurpose: "create_booking",
    payload: {},
    expiresAt: FUTURE,
    ...proposal,
  };
  const statements: string[] = [];
  const tx = {
    query: async (sql: string) => {
      statements.push(sql.trim());
      return {
        rows: sql.includes("ORDER BY created_at DESC")
          ? [{ confirmation_id: "conf_1" }]
          : [],
      };
    },
  };
  const repository = {
    withTransaction: (run: (executor: typeof tx) => unknown) => run(tx),
    findSessionById: vi.fn(async () => session),
    findProposalByRef: vi.fn(async (ref: string) =>
      ref === row.proposalRef ? row : null,
    ),
    findOperationReceiptByExecutionRef: vi.fn(async () =>
      options.receipt === undefined ? RECEIPT : options.receipt,
    ),
    findActiveSessionConfirmation: vi.fn(async () => null),
    updateProposalStatus: vi.fn(async () => undefined),
  };
  const service = new VoiceConfirmationService(
    repository as unknown as VoiceBookingRepository,
    {} as never,
    {} as never,
  );
  const onConfirmed = vi.fn();
  return {
    repository,
    onConfirmed,
    /** Nothing was written, and no effect ran. */
    expectOnlyRead() {
      expect(onConfirmed).not.toHaveBeenCalled();
      expect(repository.updateProposalStatus).not.toHaveBeenCalled();
      expect(statements.filter((sql) => !sql.startsWith("SELECT"))).toEqual([]);
    },
    answer: (decision: (typeof DECISIONS)[number]) =>
      service.respondToProposalConfirmation({
        voiceSessionId: "vs_1",
        proposalRef: "prop_1",
        decision,
        trustedContext: {
          voiceSessionId: "vs_1",
          leaseEpoch: 1,
          sessionVersion: 2,
          inputEpoch: 0,
          sourceUtteranceRefs: [],
        } as unknown as TrustedExecutionContext,
        onConfirmed,
      }),
  };
}

const LIFETIMES = [
  ["consumed", FUTURE],
  ["consumed", PAST],
  ["executed", FUTURE],
  ["executed", PAST],
] as const;

describe.each(["confirm", "unclear"] as const)(
  "%s for a stored operation",
  (decision) => {
    it.each(LIFETIMES)(
      "reads its receipt and writes nothing (%s, %s)",
      async (status, expiresAt) => {
        const f = setup({ status, expiresAt });
        expect(await f.answer(decision)).toMatchObject({
          ok: true,
          status: "accepted",
          idempotentReplay: true,
          confirmationId: "conf_1",
          recoveredReceipt: { state: "succeeded", resourceRef: "ORD-1" },
        });
        f.expectOnlyRead();
      },
    );

    it("is pending while there is no receipt", async () => {
      const f = setup(
        { status: "consumed", expiresAt: PAST },
        { receipt: null },
      );
      expect(await f.answer(decision)).toMatchObject({
        ok: false,
        errorCode: "OPERATION_PENDING",
      });
      f.expectOnlyRead();
    });
  },
);

// `w7-dryrun-replay-precheck.test.ts` fixes this code. The worker asks for the
// receipt before it tells the caller, see `worker-receipt.test.ts`.
describe.each(["reject", "correct"] as const)(
  "%s for a stored operation",
  (decision) => {
    it.each(LIFETIMES)(
      "is refused, says why, and writes nothing (%s, %s)",
      async (status, expiresAt) => {
        const f = setup({ status, expiresAt });
        expect(await f.answer(decision)).toMatchObject({
          ok: false,
          errorCode: "CONFIRMATION_NOT_ARMED",
          message: expect.stringMatching(
            /already submitted.*did not cancel or change it/,
          ),
        });
        f.expectOnlyRead();
      },
    );
  },
);

describe.each(DECISIONS)("%s for a stored operation", (decision) => {
  it.each([
    [
      "the proposal of another call",
      { voiceSessionId: "vs_2" },
      {},
      "RESOURCE_NOT_ACCESSIBLE",
    ],
    ["an ended call", {}, { dialogState: "closed" }, "OWNER_CHANGED"],
    [
      "a call a human took over",
      {},
      { controlOwner: "human" },
      "OWNER_CHANGED",
    ],
    ["an older lease", {}, { leaseEpoch: 2 }, "OWNER_CHANGED"],
    [
      "a caller who waits for a human",
      {},
      { conversationMode: "handoff_wait" },
      "HANDOFF_WAIT_ACTIVE",
    ],
  ])("never reads it for %s", async (_name, proposal, session, errorCode) => {
    const f = setup({ status: "consumed", ...proposal }, { session });
    const result = await f.answer(decision);
    expect(result).toMatchObject({ ok: false, errorCode });
    expect(JSON.stringify(result)).not.toContain("ORD-1");
    expect(
      f.repository.findOperationReceiptByExecutionRef,
    ).not.toHaveBeenCalled();
    f.expectOnlyRead();
  });
});

describe.each(DECISIONS)(
  "%s for an operation that is not stored",
  (decision) => {
    it("before the summary was played names present_confirmation", async () => {
      const f = setup({ status: "prepared" });
      expect(await f.answer(decision)).toMatchObject({
        ok: false,
        errorCode: "CONFIRMATION_NOT_ARMED",
        message: expect.stringContaining(
          "call present_confirmation with the same proposal_ref",
        ),
      });
      expect(
        f.repository.findOperationReceiptByExecutionRef,
      ).not.toHaveBeenCalled();
      f.expectOnlyRead();
    });

    it.each(["awaiting_confirmation", "invalidated", "expired"])(
      "is refused without an active question (%s)",
      async (status) => {
        const f = setup({ status });
        expect(await f.answer(decision)).toMatchObject({
          ok: false,
          errorCode: "CONFIRMATION_NOT_ARMED",
        });
        expect(
          f.repository.findOperationReceiptByExecutionRef,
        ).not.toHaveBeenCalled();
        f.expectOnlyRead();
      },
    );

    it("after its lifetime is expired", async () => {
      const f = setup({ status: "awaiting_confirmation", expiresAt: PAST });
      expect(await f.answer(decision)).toMatchObject({
        ok: false,
        errorCode: "PROPOSAL_EXPIRED",
      });
      expect(
        f.repository.findOperationReceiptByExecutionRef,
      ).not.toHaveBeenCalled();
      expect(f.onConfirmed).not.toHaveBeenCalled();
      expect(f.repository.updateProposalStatus.mock.calls[0]).toEqual([
        "id_1",
        "expired",
        expect.anything(),
      ]);
    });
  },
);
