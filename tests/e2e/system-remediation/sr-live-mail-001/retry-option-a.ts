import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  DeliveryReceipt,
  MailRunnerConfig,
} from "./mail-acceptance-runner";
import { schedulerCorroboration } from "./retry-profile";
import type { UatEvidenceRecorder } from "../shared";

const repository = "ajoe734/drts-fleet-platform";
const project = "drts-dev-devcc-20260825";
const region = "us-central1";
const drainPath = "/api/internal/scheduled-tasks/mail-outbox/drain";
const retrySuite =
  "tests/unit/system-remediation/sr-mail-retry-schedule-20261001/sr-mail-retry-schedule-20261001.test.ts";
const postgresSuite =
  "tests/integration/system-remediation/sr-mail-retry-schedule-20261001/postgres-outbox-concurrency.integration.test.ts";

// Immutable, already merged dependency evidence. These are historical test
// executions, never represented as SMTP failures observed on the live target.
export const retryTestSources = [
  {
    sha: "2ff9fc641727f838602be852dfd3833649e07fc6",
    merge: "52aab7a14d4ff1d4801fe7890b257d589aceab9b",
    run: 36877528664,
    job: 110420985211,
    pr: 2261,
    suites: [
      retrySuite,
      postgresSuite,
      "tests/unit/system-remediation/sr-notify-001/notification-delivery.test.ts",
    ],
  },
  {
    sha: "f65ff86d55721f7ad86fed64b7d6483882ea10fc",
    merge: "a5bc50654e43e7e4d9fcbf75b8a4f93ad5521760",
    run: 36952519280,
    job: 110668455916,
    pr: 2266,
    suites: [
      retrySuite,
      postgresSuite,
      "tests/unit/sr-mail-scheduler-provision-20261001.test.ts",
    ],
  },
] as const;

const retryEvidenceStages = [
  "permanent_failure",
  "historical_tests",
  "historical_log",
  "service_revision",
  "scheduler_log",
  "request_log",
  "retry_evidence_failed",
] as const;
type RetryEvidenceStage = (typeof retryEvidenceStages)[number];
const retryFailureReasons = [
  "evidence_rejected",
  "permission_denied",
  "read_failed",
] as const;
type RetryFailureReason = (typeof retryFailureReasons)[number];

/** Only these fixed codes leave this module. Command output, stderr and
 * assertion text can carry upstream messages, addresses or tokens. */
export class RetryEvidenceError extends Error {
  readonly stage: RetryEvidenceStage;
  readonly reason: RetryFailureReason;

  constructor(stage: unknown, reason: unknown) {
    const safeStage =
      retryEvidenceStages.find((known) => known === stage) ??
      "retry_evidence_failed";
    const safeReason =
      retryFailureReasons.find((known) => known === reason) ?? "read_failed";
    super(
      `Retry evidence check failed; stage=${safeStage}; reason=${safeReason}.`,
    );
    this.stage = safeStage;
    this.reason = safeReason;
  }
}

function failureReason(error: unknown): RetryFailureReason {
  if (error instanceof assert.AssertionError) return "evidence_rejected";
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === "string" &&
    /PERMISSION_DENIED|does not have permission|Resource not accessible by integration/.test(
      stderr,
    )
    ? "permission_denied"
    : "read_failed";
}

async function atStage<T>(
  stage: RetryEvidenceStage,
  check: () => T | Promise<T>,
): Promise<T> {
  try {
    return await check();
  } catch (error) {
    throw new RetryEvidenceError(stage, failureReason(error));
  }
}

type Command = (file: string, args: string[]) => Promise<string>;
const command: Command = async (file, args) => {
  const { stdout } = await promisify(execFile)(file, args, {
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
};

export function verifiedTestLog(log: string, suites: readonly string[]) {
  // gh may render ESC as the printable ^[ sequence when saving a log.
  const lines = log
    .replaceAll(String.fromCharCode(27), "^[")
    .replace(/\^\[\[[0-9;]*m/g, "")
    .split("\n");
  return suites.map((suite) => {
    const line = lines.find((entry) => entry.includes(`✓ ${suite} (`));
    const result = line?.slice(line.indexOf(`✓ ${suite} (`) + suite.length + 3);
    const count = result?.match(/^\(([1-9][0-9]*) tests?\)\s/);
    assert(count, "Dependency suite missing, failed or skipped");
    return { path: suite, passed: Number(count[1]) };
  });
}

type RunLog = {
  insertId?: string;
  timestamp?: string;
  resource?: { type?: string; labels?: Record<string, string> };
  httpRequest?: {
    status?: number;
    requestMethod?: string;
    requestUrl?: string;
  };
};
export function verifiedRunLogs(
  logs: unknown,
  revision: string,
  origin: string,
  start: string,
  end: string,
) {
  assert(Array.isArray(logs), "Missing Cloud Run request logs");
  const matches = (logs as RunLog[]).filter(
    (row) =>
      row.insertId &&
      row.resource?.type === "cloud_run_revision" &&
      row.resource.labels?.project_id === project &&
      row.resource.labels.location === region &&
      row.resource.labels.service_name === "drts-dev-api" &&
      row.resource.labels.revision_name === revision &&
      row.httpRequest?.status === 201 &&
      row.httpRequest.requestMethod === "POST" &&
      row.httpRequest.requestUrl === new URL(drainPath, origin).href &&
      Date.parse(row.timestamp ?? "") >= Date.parse(start) &&
      Date.parse(row.timestamp ?? "") <= Date.parse(end),
  );
  assert(matches.length, "No same-candidate Cloud Run drain 201 evidence");
  return matches.map((row) => ({
    insert_id: row.insertId,
    timestamp: row.timestamp,
    revision,
    status: 201,
  }));
}

async function verifyHistoricalTests(config: MailRunnerConfig, run: Command) {
  const tests = [];
  for (const source of retryTestSources) {
    await atStage("historical_tests", async () => {
      // GitHub squash merges do not retain the reviewed head as an ancestor.
      // Verify the immutable PR mapping, then the actual merge ancestry.
      const pull = JSON.parse(
        await run("gh", ["api", `repos/${repository}/pulls/${source.pr}`]),
      );
      assert(
        pull.merged === true &&
          pull.head?.sha === source.sha &&
          pull.merge_commit_sha === source.merge &&
          pull.base?.ref === "dev",
        "Dependency reviewed head does not match its merged PR",
      );
      await run("git", [
        "merge-base",
        "--is-ancestor",
        source.merge,
        config.candidateSha,
      ]);
      const metadata = JSON.parse(
        await run("gh", [
          "api",
          `repos/${repository}/actions/runs/${source.run}`,
        ]),
      );
      assert(
        metadata.head_sha === source.sha &&
          metadata.status === "completed" &&
          metadata.conclusion === "success",
        "Dependency candidate CI is not successful",
      );
      const job = JSON.parse(
        await run("gh", [
          "api",
          `repos/${repository}/actions/jobs/${source.job}`,
        ]),
      );
      assert(
        job.run_id === source.run &&
          job.head_sha === source.sha &&
          job.status === "completed" &&
          job.conclusion === "success",
        "Dependency test job mismatch",
      );
    });
    const suites = await atStage("historical_log", async () =>
      // gh >= 2.97.0 exits 1 with no output when a response holds terminal
      // escape sequences, and every Actions job log does. The log is parsed,
      // not shown.
      verifiedTestLog(
        await run("gh", [
          "api",
          `repos/${repository}/actions/jobs/${source.job}/logs`,
          "--allow-escape-sequences",
        ]),
        source.suites,
      ),
    );
    tests.push({
      candidate_sha: source.sha,
      merge_sha: source.merge,
      job_url: `https://github.com/${repository}/actions/runs/${source.run}/job/${source.job}`,
      pr_url: `https://github.com/${repository}/pull/${source.pr}`,
      suites,
    });
  }
  return tests;
}
export type HistoricalRetryTests = Awaited<
  ReturnType<typeof verifyHistoricalTests>
>;

/** Reads the current revision and its recent drains; never reuse a result. */
async function readLiveDrains(config: MailRunnerConfig, run: Command) {
  const cloud = async (...args: string[]) =>
    JSON.parse(
      await run("gcloud", [...args, `--project=${project}`, "--format=json"]),
    );
  const { revision, created } = await atStage("service_revision", async () => {
    const service = await cloud(
      "run",
      "services",
      "describe",
      "drts-dev-api",
      `--region=${region}`,
    );
    const traffic = service.status?.traffic;
    assert(
      Array.isArray(traffic) &&
        traffic.length === 1 &&
        traffic[0].percent === 100,
      "Ambiguous retry target revision",
    );
    const revision = traffic[0].revisionName;
    assert(
      typeof revision === "string" &&
        /^drts-dev-api-[a-z0-9-]+$/.test(revision),
      "Invalid revision",
    );
    const deployment = await cloud(
      "run",
      "revisions",
      "describe",
      revision,
      `--region=${region}`,
    );
    const environment = deployment.spec?.containers?.[0]?.env;
    assert(
      Array.isArray(environment) &&
        environment.some(
          (entry: { name: string; value?: string }) =>
            entry.name === "DRTS_CANDIDATE_SHA" &&
            entry.value === config.candidateSha,
        ),
      "Retry revision candidate mismatch",
    );
    const created = Date.parse(deployment.metadata?.creationTimestamp);
    assert(Number.isFinite(created), "Missing revision creation time");
    return { revision, created };
  });
  const end = new Date().toISOString();
  const start = new Date(
    Math.max(created, Date.parse(end) - 15 * 60_000),
  ).toISOString();
  const window = `timestamp>="${start}" AND timestamp<="${end}"`;
  const scheduler = await atStage("scheduler_log", async () =>
    schedulerCorroboration(
      await cloud(
        "logging",
        "read",
        `resource.type="cloud_scheduler_job" AND resource.labels.job_id="drts-dev-mail-outbox-drain" AND ${window}`,
        "--limit=100",
      ),
      start,
      end,
    ),
  );
  const requests = await atStage("request_log", async () =>
    verifiedRunLogs(
      await cloud(
        "logging",
        "read",
        `resource.type="cloud_run_revision" AND resource.labels.revision_name="${revision}" AND httpRequest.status=201 AND ${window}`,
        "--limit=1000",
      ),
      revision,
      config.apiOrigin,
      start,
      end,
    ),
  );
  return { start, end, scheduler, requests };
}

/** Every option A check that needs no delivery ID. Run it before anything
 * revokes, resends or mails, so unreadable evidence costs nothing. All commands
 * are read-only. Only the immutable historical tests are returned for reuse;
 * observeDisclosedRetry reads the live Scheduler and Cloud Run logs again.
 */
export async function preflightDisclosedRetry(
  config: MailRunnerConfig,
  run: Command = command,
): Promise<HistoricalRetryTests> {
  const tests = await verifyHistoricalTests(config, run);
  await readLiveDrains(config, run);
  return tests;
}

/** User option A, 2026-10-05: historical tests + live scheduler availability +
 * live permanent-failure tracking. This deliberately does NOT prove a live
 * retryable SMTP failure. All commands are read-only; there is no drain call.
 */
export async function observeDisclosedRetry(
  config: MailRunnerConfig,
  negativeId: string,
  negative: DeliveryReceipt,
  tests: HistoricalRetryTests,
  recorder: UatEvidenceRecorder,
  run: Command = command,
) {
  await atStage("permanent_failure", () => {
    assert(
      /^[a-f0-9-]{36}$/.test(negativeId),
      "Invalid permanent failure delivery ID",
    );
    const attempts = negative.readback?.attempts;
    assert(
      negative.status === "failed" &&
        !negative.providerMessageId &&
        negative.errorCode === "SMTP_RECIPIENT_NOT_ALLOWLISTED" &&
        negative.readback?.delivery_id === negativeId &&
        negative.readback?.tenant_id === config.tenantId &&
        Array.isArray(attempts) &&
        attempts.length === 1 &&
        attempts[0].outcome === "failed" &&
        attempts[0].retryable === false &&
        attempts[0].error_code === "SMTP_RECIPIENT_NOT_ALLOWLISTED" &&
        attempts[0].acknowledgement === null,
      "Missing durable non-retryable live failure",
    );
  });
  await atStage("historical_tests", () =>
    assert.deepEqual(
      tests.map((test) => test.merge_sha),
      retryTestSources.map((source) => source.merge),
      "Missing preflighted dependency tests",
    ),
  );
  const { start, end, scheduler, requests } = await readLiveDrains(config, run);
  recorder.recordResourceId("retry_option_a", negativeId, {
    candidate_sha: config.candidateSha,
    mode: "historical_tests_plus_live_scheduler",
    live_retryable_failure_observed: false,
    fault_injection_performed: false,
    tests,
    started_at: start,
    ended_at: end,
    scheduler,
    cloud_run: requests,
    permanent_failure_delivery_id: negativeId,
    disclosure:
      "No live retryable SMTP failure was observed or injected. User option A (2026-10-05) accepts historical unit/Postgres tests, live Scheduler completions and same-candidate Cloud Run 201s, plus live non-retryable failure tracking. Scheduler availability is not a per-delivery retry trace.",
  });
  // This explicit user-approved substitute is disclosed above, not entered as
  // an outstanding gate. Other missing live surfaces remain fail-closed.
  return true;
}
