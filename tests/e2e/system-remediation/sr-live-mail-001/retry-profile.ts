import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  realReadDeliveryReceipt,
  type DeliveryReceipt,
  type MailRunnerConfig,
} from "./mail-acceptance-runner";
import { observeInvitationMailbox } from "./mailbox-observer";
import type { UatEvidenceRecorder } from "../shared";

type AttemptAcknowledgement = {
  provider?: string;
  response?: string;
  provider_message_id?: string | null;
  accepted_at?: string;
};
type Attempt = {
  attempt_id: string;
  attempt_no: number;
  outcome: string;
  retryable: boolean;
  started_at: string;
  finished_at: string | null;
  error_code?: string | null;
  acknowledgement?: AttemptAcknowledgement | null;
};
function nonEmptyString(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.trim() === value
  );
}
function parseTimestamp(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
}
function receiptIdentity(receipt: DeliveryReceipt) {
  const deliveryId = receipt.readback?.delivery_id;
  const tenantId = receipt.readback?.tenant_id;
  assert(
    nonEmptyString(deliveryId) && nonEmptyString(tenantId),
    "Missing delivery_id or tenant_id in retry receipt",
  );
  return { deliveryId, tenantId };
}
function isValidRetryableNonSentAttempt(entry: Attempt): boolean {
  return (
    (entry.outcome === "failed" || entry.outcome === "uncertain") &&
    entry.retryable === true &&
    entry.acknowledgement == null
  );
}
function assertAttemptSequence(list: Attempt[], message: string) {
  assert(list.length > 0, message);
  const seenIds = new Set<string>();
  let previousFinishedAt = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < list.length; index++) {
    const entry = list[index]!;
    const startedAt = parseTimestamp(entry.started_at);
    const finishedAt = parseTimestamp(entry.finished_at);
    assert(
      nonEmptyString(entry.attempt_id) &&
        !seenIds.has(entry.attempt_id) &&
        typeof entry.attempt_no === "number" &&
        Number.isInteger(entry.attempt_no) &&
        entry.attempt_no === index + 1 &&
        Number.isFinite(startedAt) &&
        Number.isFinite(finishedAt) &&
        finishedAt >= startedAt &&
        startedAt >= previousFinishedAt,
      message,
    );
    seenIds.add(entry.attempt_id);
    previousFinishedAt = finishedAt;
  }
}
function attempts(receipt: DeliveryReceipt) {
  assert(
    Array.isArray(receipt.readback?.attempts),
    "No durable retry attempts",
  );
  return receipt.readback.attempts as Attempt[];
}
export function assertQueuedRetry(receipt: DeliveryReceipt) {
  const message =
    "Need an actual queued retryable failure; an already-sent or permanent failure is not a retry observation";
  const list = attempts(receipt);
  const due = parseTimestamp(receipt.readback?.next_attempt_at);
  assert(
    receipt.status === "queued" &&
      receipt.readback?.status === "queued" &&
      !receipt.providerMessageId &&
      nonEmptyString(receipt.readback?.delivery_id) &&
      nonEmptyString(receipt.readback?.tenant_id),
    message,
  );
  assertAttemptSequence(list, message);
  const last = list.at(-1)!;
  assert(
    list.every(isValidRetryableNonSentAttempt) &&
      last.outcome === "failed" &&
      last.retryable === true &&
      Number.isFinite(due) &&
      due > parseTimestamp(last.finished_at),
    message,
  );
  return due;
}
export function assertBackgroundTransition(
  before: DeliveryReceipt,
  after: DeliveryReceipt,
) {
  const due = assertQueuedRetry(before);
  const beforeIdentity = receiptIdentity(before);
  const afterIdentity = receiptIdentity(after);
  assert(
    afterIdentity.deliveryId === beforeIdentity.deliveryId &&
      afterIdentity.tenantId === beforeIdentity.tenantId,
    "Background retry receipt delivery_id or tenant_id mismatch",
  );
  const previous = attempts(before);
  const next = attempts(after);
  assert(
    after.status === "sent" &&
      after.readback?.status === "sent" &&
      after.readback?.next_attempt_at === null &&
      Number.isFinite(parseTimestamp(after.readback?.sent_at)) &&
      next.length > previous.length,
    "No durable, due-time background retry transition",
  );
  assertAttemptSequence(
    next,
    "Invalid, duplicate, or out-of-order background retry attempt sequence",
  );
  assert(
    previous.every((entry, index) => {
      const matched = next[index]!;
      return (
        entry.attempt_id === matched.attempt_id &&
        entry.attempt_no === matched.attempt_no &&
        entry.outcome === matched.outcome &&
        entry.retryable === matched.retryable &&
        entry.started_at === matched.started_at &&
        entry.finished_at === matched.finished_at &&
        (entry.error_code ?? null) === (matched.error_code ?? null) &&
        entry.acknowledgement == null &&
        matched.acknowledgement == null
      );
    }),
    "Background retry receipt altered prior attempt history",
  );
  const added = next.slice(previous.length);
  const intermediate = added.slice(0, -1);
  const success = added.at(-1)!;
  const sentAttempts = next.filter((entry) => entry.outcome === "sent");
  assert(
    sentAttempts.length === 1 &&
      success.outcome === "sent" &&
      success.retryable === false &&
      (success.error_code ?? null) === null &&
      intermediate.every(isValidRetryableNonSentAttempt) &&
      parseTimestamp(added[0]!.started_at) >= due &&
      parseTimestamp(success.started_at) >= due,
    "No durable, due-time background retry transition",
  );
  const providerMessageId = success.acknowledgement?.provider_message_id;
  assert(
    nonEmptyString(after.providerMessageId) &&
      nonEmptyString(providerMessageId) &&
      providerMessageId === after.providerMessageId,
    "Background retry sent receipt provider_message_id mismatch",
  );
}

type SchedulerLog = {
  insertId?: string;
  timestamp?: string;
  resource?: { labels?: Record<string, string> };
  jsonPayload?: { "@type"?: string; status?: string };
  httpRequest?: { status?: number };
};
export function schedulerCorroboration(
  logs: unknown,
  start: string,
  end: string,
) {
  assert(Array.isArray(logs), "Missing Scheduler completion logs");
  const matches = (logs as SchedulerLog[]).filter((entry) => {
    const labels = entry.resource?.labels;
    const status = entry.jsonPayload?.status;
    const timestamp = Date.parse(entry.timestamp ?? "");
    // A failure wins over the HTTP field. Cloud Run requests/OPTIONS and
    // Scheduler AttemptStarted do not prove completion.
    return (
      entry.insertId &&
      labels?.job_id === "drts-dev-mail-outbox-drain" &&
      labels.location === "us-central1" &&
      labels.project_id === "drts-dev-devcc-20260825" &&
      entry.jsonPayload?.["@type"] ===
        "type.googleapis.com/google.cloud.scheduler.logging.AttemptFinished" &&
      timestamp >= Date.parse(start) &&
      timestamp <= Date.parse(end) &&
      (status === "OK" ||
        (!status &&
          (entry.httpRequest?.status ?? 0) >= 200 &&
          (entry.httpRequest?.status ?? 0) < 300))
    );
  });
  assert(
    matches.length > 0,
    "No successful same-window Scheduler AttemptFinished evidence",
  );
  return matches.map((row) => ({
    insert_id: row.insertId,
    timestamp: row.timestamp,
    job_id: row.resource!.labels!.job_id,
    status: row.jsonPayload!.status ?? null,
    http_status: row.httpRequest?.status ?? null,
  }));
}

/** Observe only: never call drain, change SMTP settings, or synthesize failures.
 * The before/after receipts prove background work; Scheduler completion logs
 * corroborate availability in the same interval, not a per-delivery trace.
 */
export async function observeBackgroundRetry(
  config: MailRunnerConfig,
  deliveryId: string,
  recorder: UatEvidenceRecorder,
) {
  assert(
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(deliveryId),
    "Invalid retry delivery ID",
  );
  const started = new Date().toISOString();
  const before = await realReadDeliveryReceipt(config, deliveryId, recorder);
  assertQueuedRetry(before);
  recorder.recordResourceId("retry_before", deliveryId, before.readback);
  const deadline = Date.now() + 300_000;
  let after = before;
  while (Date.now() < deadline && after.status === "queued") {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    after = await realReadDeliveryReceipt(config, deliveryId, recorder);
  }
  recorder.recordResourceId("retry_after", deliveryId, after.readback);
  assertBackgroundTransition(before, after);
  const observation = await observeInvitationMailbox(config, deliveryId);
  recorder.recordResourceId("retry_mailbox", deliveryId, observation);
  // Allow logging ingestion to settle without triggering any job ourselves.
  const end = new Date(Date.now() + 60_000).toISOString();
  for (let attempt = 0; attempt < 6; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const filter =
      'resource.type="cloud_scheduler_job" AND resource.labels.job_id="drts-dev-mail-outbox-drain" AND resource.labels.location="us-central1" AND timestamp>="' +
      started +
      '" AND timestamp<="' +
      end +
      '"';
    const { stdout } = await promisify(execFile)(
      "gcloud",
      [
        "logging",
        "read",
        filter,
        "--project=drts-dev-devcc-20260825",
        "--format=json",
        "--limit=30",
      ],
      { timeout: 20_000, maxBuffer: 1_048_576 },
    );
    try {
      const logs = schedulerCorroboration(JSON.parse(stdout), started, end);
      recorder.recordResourceId("retry_scheduler_corroboration", deliveryId, {
        started_at: started,
        end_at: end,
        completions: logs,
      });
      return true;
    } catch {
      if (attempt === 5)
        throw new Error(
          "Scheduler corroboration unavailable; background retry remains incomplete",
        );
    }
  }
  return false;
}
