import { describe, expect, it } from "vitest";
import {
  assertQueuedRetry,
  assertBackgroundTransition,
  schedulerCorroboration,
} from "../../../e2e/system-remediation/sr-live-mail-001/retry-profile";
import type { DeliveryReceipt } from "../../../e2e/system-remediation/sr-live-mail-001/mail-acceptance-runner";
import { deepToSnakeCase } from "../../../../apps/api/src/common/snake-case.interceptor";
import type { MailDeliveryReceiptView } from "../../../../packages/contracts/src/index";

const first = {
  attemptId: "attempt-1",
  attemptNo: 1,
  startedAt: "2026-10-02T01:00:00Z",
  finishedAt: "2026-10-02T01:00:01Z",
  outcome: "failed" as const,
  errorCode: "SMTP_TRANSIENT_FAILURE",
  retryable: true,
  acknowledgement: null,
};
const next = {
  ...first,
  attemptId: "attempt-2",
  attemptNo: 2,
  startedAt: "2026-10-02T01:01:00Z",
  finishedAt: "2026-10-02T01:01:01Z",
  outcome: "sent" as const,
  errorCode: null,
  retryable: false,
  acknowledgement: {
    provider: "smtp",
    providerMessageId: "gmail-queue-id",
    response: "masked",
    acceptedAt: "2026-10-02T01:01:01Z",
  },
};
function toDeliveryReceipt(value: MailDeliveryReceiptView): DeliveryReceipt {
  return {
    status: value.status,
    providerMessageId:
      value.attempts.at(-1)?.acknowledgement?.providerMessageId ?? null,
    attempts: value.attempts.length,
    lastOutcome: value.attempts.at(-1)?.outcome ?? null,
    errorCode: value.attempts.at(-1)?.errorCode ?? null,
    readback: deepToSnakeCase(value) as Record<string, unknown>,
  };
}
function receipts(): [DeliveryReceipt, DeliveryReceipt] {
  const before: MailDeliveryReceiptView = {
    deliveryId: "delivery-1",
    tenantId: "tenant-1",
    status: "queued",
    queuedAt: "2026-10-02T01:00:00Z",
    sentAt: null,
    nextAttemptAt: "2026-10-02T01:00:31Z",
    attempts: [first],
  };
  const after: MailDeliveryReceiptView = {
    ...before,
    status: "sent",
    sentAt: "2026-10-02T01:01:01Z",
    nextAttemptAt: null,
    attempts: [first, next],
  };
  return [toDeliveryReceipt(before), toDeliveryReceipt(after)];
}
function makeView(
  overrides: Partial<MailDeliveryReceiptView> = {},
): MailDeliveryReceiptView {
  return {
    deliveryId: "delivery-1",
    tenantId: "tenant-1",
    status: "queued",
    queuedAt: "2026-10-02T01:00:00Z",
    sentAt: null,
    nextAttemptAt: "2026-10-02T01:00:31Z",
    attempts: [first],
    ...overrides,
  };
}
const intermediateFailure = {
  ...first,
  attemptId: "attempt-2",
  attemptNo: 2,
  startedAt: "2026-10-02T01:01:00Z",
  finishedAt: "2026-10-02T01:01:01Z",
};
const thirdSent = {
  ...next,
  attemptId: "attempt-3",
  attemptNo: 3,
  startedAt: "2026-10-02T01:02:00Z",
  finishedAt: "2026-10-02T01:02:01Z",
  acknowledgement: {
    ...next.acknowledgement,
    acceptedAt: "2026-10-02T01:02:01Z",
  },
};
describe("background retry requires actual receipt progression", () => {
  it("accepts a real wire-shaped queued failure followed by a successful new attempt after its due time", () => {
    const [before, after] = receipts();
    expect(() => assertBackgroundTransition(before, after)).not.toThrow();
  });
  it("accepts multiple legitimate retryable failures followed by a unique due-time sent attempt", () => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:02:01Z",
        nextAttemptAt: null,
        attempts: [first, intermediateFailure, thirdSent],
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).not.toThrow();
  });
  it("rejects failed(a) -> sent(a) when an existing attempt_id is reused", () => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:01:01Z",
        nextAttemptAt: null,
        attempts: [first, { ...next, attemptId: "attempt-1", attemptNo: 2 }],
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).toThrow();
  });
  it("rejects duplicate attempt_id among newly added attempts: failed(a) -> failed(b) -> sent(b)", () => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:02:01Z",
        nextAttemptAt: null,
        attempts: [
          first,
          intermediateFailure,
          { ...thirdSent, attemptId: "attempt-2" },
        ],
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).toThrow();
  });
  it.each([
    ["reused attempt_no 1", [first, { ...next, attemptNo: 1 }]],
    [
      "duplicate attempt_no 2",
      [first, intermediateFailure, { ...thirdSent, attemptNo: 2 }],
    ],
    ["skipped attempt_no 3", [first, { ...next, attemptNo: 3 }]],
  ])("rejects non-sequential attempt_no: %s", (_label, attemptList) => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:02:01Z",
        nextAttemptAt: null,
        attempts: attemptList,
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).toThrow();
  });
  it("rejects failed(a) -> sent(b) -> sent(c) when multiple sent attempts exist", () => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:02:01Z",
        nextAttemptAt: null,
        attempts: [
          first,
          next,
          {
            ...thirdSent,
            acknowledgement: {
              ...thirdSent.acknowledgement,
              providerMessageId: "gmail-queue-id-2",
            },
          },
        ],
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).toThrow();
  });
  it("rejects an attempt occurring after a sent attempt even when delivery status is sent", () => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:01:01Z",
        nextAttemptAt: null,
        attempts: [
          first,
          next,
          {
            ...intermediateFailure,
            attemptId: "attempt-3",
            attemptNo: 3,
            startedAt: "2026-10-02T01:02:00Z",
            finishedAt: "2026-10-02T01:02:01Z",
          },
        ],
      }),
    );
    expect(() =>
      assertBackgroundTransition(before, {
        ...after,
        providerMessageId: "gmail-queue-id",
      }),
    ).toThrow();
  });
  it("rejects a prior sent attempt already present in before: sent(a) -> failed(b)", () => {
    const priorSent = {
      ...first,
      outcome: "sent" as const,
      errorCode: null,
      retryable: false,
      acknowledgement: next.acknowledgement,
    };
    const before = toDeliveryReceipt(makeView({ attempts: [priorSent] }));
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:00:01Z",
        nextAttemptAt: null,
        attempts: [
          priorSent,
          { ...intermediateFailure, attemptId: "attempt-2", attemptNo: 2 },
        ],
      }),
    );
    expect(() => assertQueuedRetry(before)).toThrow(/actual queued/);
    expect(() => assertBackgroundTransition(before, after)).toThrow(
      /actual queued/,
    );
  });
  it("rejects non-retryable intermediate failures and intermediate failures with acknowledgements", () => {
    const before = toDeliveryReceipt(makeView());
    const nonRetryable = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:02:01Z",
        nextAttemptAt: null,
        attempts: [
          first,
          { ...intermediateFailure, retryable: false },
          thirdSent,
        ],
      }),
    );
    expect(() => assertBackgroundTransition(before, nonRetryable)).toThrow();
    const withAck = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:02:01Z",
        nextAttemptAt: null,
        attempts: [
          first,
          { ...intermediateFailure, acknowledgement: next.acknowledgement },
          thirdSent,
        ],
      }),
    );
    expect(() => assertBackgroundTransition(before, withAck)).toThrow();
  });
  it.each([
    ["different delivery_id", { deliveryId: "delivery-2" }],
    ["missing delivery_id", { deliveryId: "" }],
    ["different tenant_id", { tenantId: "tenant-2" }],
    ["missing tenant_id", { tenantId: "" }],
  ])("rejects receipt identity mismatch: %s", (_label, override) => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:01:01Z",
        nextAttemptAt: null,
        attempts: [first, next],
        ...override,
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).toThrow();
  });
  it("rejects provider_message_id missing or inconsistent with the unique sent acknowledgement", () => {
    const before = toDeliveryReceipt(makeView());
    const noAck = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:01:01Z",
        nextAttemptAt: null,
        attempts: [first, { ...next, acknowledgement: null }],
      }),
    );
    expect(() =>
      assertBackgroundTransition(before, {
        ...noAck,
        providerMessageId: "gmail-queue-id",
      }),
    ).toThrow();
    const nullMsgId = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:01:01Z",
        nextAttemptAt: null,
        attempts: [
          first,
          {
            ...next,
            acknowledgement: {
              ...next.acknowledgement,
              providerMessageId: null,
            },
          },
        ],
      }),
    );
    expect(() =>
      assertBackgroundTransition(before, {
        ...nullMsgId,
        providerMessageId: "gmail-queue-id",
      }),
    ).toThrow();
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:01:01Z",
        nextAttemptAt: null,
        attempts: [first, next],
      }),
    );
    expect(() =>
      assertBackgroundTransition(before, {
        ...after,
        providerMessageId: "other-provider-id",
      }),
    ).toThrow();
  });
  it("rejects intermediate failure earlier than next_attempt_at even when final sent is after due time", () => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:02:01Z",
        nextAttemptAt: null,
        attempts: [
          first,
          {
            ...intermediateFailure,
            startedAt: "2026-10-02T01:00:05Z",
            finishedAt: "2026-10-02T01:00:06Z",
          },
          thirdSent,
        ],
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).toThrow();
  });
  it.each([
    ["mutated started_at", { ...first, startedAt: "2026-10-02T01:00:00.500Z" }],
    ["mutated outcome", { ...first, outcome: "uncertain" as const }],
  ])("rejects mutated prior attempt history: %s", (_label, mutatedFirst) => {
    const before = toDeliveryReceipt(makeView());
    const after = toDeliveryReceipt(
      makeView({
        status: "sent",
        sentAt: "2026-10-02T01:01:01Z",
        nextAttemptAt: null,
        attempts: [mutatedFirst, next],
      }),
    );
    expect(() => assertBackgroundTransition(before, after)).toThrow();
  });
  it("does not turn permanent allowlist rejection or an already-sent record into retry evidence", () => {
    const [before, after] = receipts();
    expect(() => assertQueuedRetry(after)).toThrow(/actual queued/);
    expect(() => assertQueuedRetry({ ...before, status: "failed" })).toThrow();
    const permanent = structuredClone(before);
    (
      permanent.readback!.attempts as Array<{ retryable: boolean }>
    )[0]!.retryable = false;
    expect(() => assertQueuedRetry(permanent)).toThrow();
  });
  it("rejects reused attempts, missing acknowledgements and attempts earlier than next_attempt_at", () => {
    const [before, after] = receipts();
    expect(() =>
      assertBackgroundTransition(before, { ...after, providerMessageId: null }),
    ).toThrow();
    expect(() => assertBackgroundTransition(before, before)).toThrow();
    const early = structuredClone(after);
    (early.readback!.attempts as Array<{ started_at: string }>)[1]!.started_at =
      "2026-10-02T01:00:02Z";
    expect(() => assertBackgroundTransition(before, early)).toThrow();
  });
});
const start = "2026-10-02T01:00:00Z";
const end = "2026-10-02T01:03:00Z";
const completion = {
  insertId: "log-actual",
  timestamp: "2026-10-02T01:01:02Z",
  resource: {
    labels: {
      project_id: "drts-dev-devcc-20260825",
      location: "us-central1",
      job_id: "drts-dev-mail-outbox-drain",
    },
  },
  jsonPayload: {
    "@type":
      "type.googleapis.com/google.cloud.scheduler.logging.AttemptFinished",
    status: "OK",
  },
  httpRequest: { status: 201 },
};
describe("scheduler completion is corroboration, never fabricated success", () => {
  it("records a successful matching job completion", () => {
    expect(schedulerCorroboration([completion], start, end)).toMatchObject([
      { insert_id: "log-actual", status: "OK" },
    ]);
  });
  it.each([
    { ...completion, timestamp: "2026-10-01T01:00:00Z" },
    {
      ...completion,
      jsonPayload: { ...completion.jsonPayload, status: "UNAUTHENTICATED" },
    },
    {
      ...completion,
      jsonPayload: {
        ...completion.jsonPayload,
        "@type":
          "type.googleapis.com/google.cloud.scheduler.logging.AttemptStarted",
      },
    },
    {
      ...completion,
      resource: {
        labels: { ...completion.resource.labels, job_id: "other-job" },
      },
    },
  ])("rejects stale, failed, wrong-job and start-only logs", (log) => {
    expect(() => schedulerCorroboration([log], start, end)).toThrow();
  });
});
