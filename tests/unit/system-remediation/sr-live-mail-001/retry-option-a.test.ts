import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  observeDisclosedRetry,
  preflightDisclosedRetry,
  RetryEvidenceError,
  retryTestSources,
  verifiedTestLog,
  verifiedRunLogs,
} from "../../../e2e/system-remediation/sr-live-mail-001/retry-option-a";
import type {
  DeliveryReceipt,
  MailRunnerConfig,
} from "../../../e2e/system-remediation/sr-live-mail-001/mail-acceptance-runner";
import { UatEvidenceRecorder } from "../../../e2e/system-remediation/shared";

const sha = "a".repeat(40);
const origin = "https://api.mail-test.org";
const id = "5155c156-0000-0000-0000-000000000001";
const config = {
  candidateSha: sha,
  tenantId: "tenant-1",
  apiOrigin: origin,
} as MailRunnerConfig;
const revision = "drts-dev-api-00001-abc";
function negative(): DeliveryReceipt {
  return {
    status: "failed",
    providerMessageId: null,
    attempts: 1,
    lastOutcome: "failed",
    errorCode: "SMTP_RECIPIENT_NOT_ALLOWLISTED",
    readback: {
      delivery_id: id,
      tenant_id: config.tenantId,
      attempts: [
        {
          outcome: "failed",
          retryable: false,
          error_code: "SMTP_RECIPIENT_NOT_ALLOWLISTED",
          acknowledgement: null,
        },
      ],
    },
  };
}
function cloudLog() {
  return {
    insertId: "run-log",
    timestamp: new Date().toISOString(),
    resource: {
      type: "cloud_run_revision",
      labels: {
        project_id: "drts-dev-devcc-20260825",
        location: "us-central1",
        service_name: "drts-dev-api",
        revision_name: revision,
      },
    },
    httpRequest: {
      status: 201,
      requestMethod: "POST",
      requestUrl: origin + "/api/internal/scheduled-tasks/mail-outbox/drain",
    },
  };
}
function fixture() {
  const recorder = new UatEvidenceRecorder({
    taskId: "sr-live-mail-001",
    baseSha: sha,
  });
  const run = vi.fn(async (file: string, args: string[]) => {
    if (file === "git") return "";
    if (file === "gh") {
      const path = args[1]!;
      const source = retryTestSources.find(
        (row) =>
          path.includes(String(row.run)) ||
          path.includes(String(row.job)) ||
          path.endsWith(`/pulls/${row.pr}`),
      )!;
      if (path.includes("/pulls/"))
        return JSON.stringify({
          merged: true,
          head: { sha: source.sha },
          merge_commit_sha: source.merge,
          base: { ref: "dev" },
        });
      if (path.endsWith("/logs") && !args.includes("--allow-escape-sequences"))
        throw new Error("the response contains terminal escape sequences");
      if (path.endsWith("/logs"))
        return source.suites
          .map((suite) => `✓ ${suite} (2 tests) 10ms`)
          .join("\n");
      return JSON.stringify({
        head_sha: source.sha,
        run_id: source.run,
        status: "completed",
        conclusion: "success",
      });
    }
    if (args[1] === "services")
      return JSON.stringify({
        status: { traffic: [{ percent: 100, revisionName: revision }] },
      });
    if (args[1] === "revisions")
      return JSON.stringify({
        metadata: {
          creationTimestamp: new Date(Date.now() - 60_000).toISOString(),
        },
        spec: {
          containers: [{ env: [{ name: "DRTS_CANDIDATE_SHA", value: sha }] }],
        },
      });
    if (args[2]!.includes("cloud_scheduler_job"))
      return JSON.stringify([
        {
          insertId: "scheduler-log",
          timestamp: new Date(Date.now() - 1000).toISOString(),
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
        },
      ]);
    const row = cloudLog();
    row.timestamp = new Date(Date.now() - 1000).toISOString();
    return JSON.stringify([row]);
  });
  return { run, recorder };
}
type Run = (file: string, args: string[]) => Promise<string>;
async function optionA(run: Run, recorder: UatEvidenceRecorder) {
  const tests = await preflightDisclosedRetry(config, run);
  return observeDisclosedRetry(config, id, negative(), tests, recorder, run);
}
describe("user-authorized retry option A", () => {
  it("retrieves pinned tests and same-candidate live logs, discloses the limitation and never mutates infrastructure", async () => {
    const { run, recorder } = fixture();
    await expect(optionA(run, recorder)).resolves.toBe(true);
    const evidence = JSON.stringify(recorder.finalize("failed"));
    expect(evidence).toContain('"live_retryable_failure_observed":false');
    expect(evidence).toContain("historical_tests_plus_live_scheduler");
    expect(evidence).toContain("scheduler-log");
    expect(evidence).toContain("run-log");
    expect(evidence).toContain(
      "No live retryable SMTP failure was observed or injected",
    );
    expect(recorder.finalize("failed").unimplementedLiveSurfaces).toEqual([]);
    expect(
      run.mock.calls.every(
        ([file, args]) =>
          file !== "gcloud" ||
          ["describe", "read"].includes(args[1]!) ||
          args[2] === "describe",
      ),
    ).toBe(true);
  });
  it.each(["tenant", "retryable", "ack", "two-attempts"])(
    "rejects invalid live permanent failure: %s",
    async (kind) => {
      const receipt = negative();
      const attempts = receipt.readback!.attempts as Record<string, unknown>[];
      if (kind === "tenant") receipt.readback!.tenant_id = "other";
      if (kind === "retryable") attempts[0]!.retryable = true;
      if (kind === "ack")
        attempts[0]!.acknowledgement = { provider_message_id: "bad" };
      if (kind === "two-attempts") attempts.push({ ...attempts[0] });
      const { run, recorder } = fixture();
      const tests = await preflightDisclosedRetry(config, run);
      run.mockClear();
      await expect(
        observeDisclosedRetry(config, id, receipt, tests, recorder, run),
      ).rejects.toMatchObject({
        stage: "permanent_failure",
        reason: "evidence_rejected",
      });
      expect(run).not.toHaveBeenCalled();
    },
  );
  const unusable = [
    ["ancestry", "historical_tests", "read_failed"],
    ["pr-mapping", "historical_tests", "evidence_rejected"],
    ["ci-sha", "historical_tests", "evidence_rejected"],
    ["ci-failed", "historical_tests", "evidence_rejected"],
    ["test-skipped", "historical_log", "evidence_rejected"],
    ["revision", "service_revision", "evidence_rejected"],
    ["split-traffic", "service_revision", "evidence_rejected"],
    ["logs", "scheduler_log", "evidence_rejected"],
    ["request-logs", "request_log", "evidence_rejected"],
  ] as const;
  function degraded(kind: (typeof unusable)[number][0], good: Run): Run {
    return async (file, args) => {
      if (kind === "ancestry" && file === "git")
        throw new Error("not ancestor");
      const value = await good(file, args);
      if (kind === "pr-mapping" && args[1]?.includes("/pulls/"))
        return value.replace('"merged":true', '"merged":false');
      if (kind === "ci-sha" && file === "gh" && !args[1]!.endsWith("/logs"))
        return value.replace(/"head_sha":"[a-f0-9]+"/, '"head_sha":"wrong"');
      if (kind === "ci-failed" && file === "gh")
        return value.replace('"success"', '"failure"');
      if (kind === "test-skipped" && args[1]?.endsWith("/logs"))
        return value.replace("✓", "↓");
      if (kind === "revision" && args[1] === "revisions")
        return value.replace(sha, "b".repeat(40));
      if (kind === "split-traffic" && args[1] === "services")
        return value.replace("100", "50");
      if (kind === "logs" && file === "gcloud" && args[0] === "logging")
        return "[]";
      if (kind === "request-logs" && args[2]?.includes("cloud_run_revision"))
        return "[]";
      return value;
    };
  }
  it.each(unusable)(
    "fails closed for unavailable or mismatched evidence: %s",
    async (kind, stage, reason) => {
      const { run, recorder } = fixture();
      await expect(
        preflightDisclosedRetry(config, degraded(kind, run)),
      ).rejects.toMatchObject({ stage, reason });
      await expect(optionA(degraded(kind, run), recorder)).rejects.toThrow(
        RetryEvidenceError,
      );
      expect(JSON.stringify(recorder.finalize("failed"))).not.toContain(
        '"retry_option_a"',
      );
    },
  );
  it.each(unusable.slice(5))(
    "does not let a passed preflight stand in for live evidence lost later: %s",
    async (kind, stage, reason) => {
      const { run, recorder } = fixture();
      const tests = await preflightDisclosedRetry(config, run);
      await expect(
        observeDisclosedRetry(
          config,
          id,
          negative(),
          tests,
          recorder,
          degraded(kind, run),
        ),
      ).rejects.toMatchObject({ stage, reason });
      expect(JSON.stringify(recorder.finalize("failed"))).not.toContain(
        '"retry_option_a"',
      );
    },
  );
  it("reuses only the immutable tests and records freshly read live logs", async () => {
    const { run, recorder } = fixture();
    const tests = await preflightDisclosedRetry(config, run);
    run.mockClear();
    const reread: Run = async (file, args) =>
      (await run(file, args))
        .replace('"scheduler-log"', '"scheduler-log-reread"')
        .replace('"run-log"', '"run-log-reread"');
    await observeDisclosedRetry(
      config,
      id,
      negative(),
      tests,
      recorder,
      reread,
    );
    expect(
      run.mock.calls.map(([file, args]) => `${file} ${args[0]} ${args[1]}`),
    ).toEqual([
      "gcloud run services",
      "gcloud run revisions",
      "gcloud logging read",
      "gcloud logging read",
    ]);
    const evidence = recorder
      .finalize("failed")
      .trackedResources.find((entry) => entry.type === "retry_option_a");
    expect(evidence?.metadata).toMatchObject({
      tests,
      scheduler: [{ insert_id: "scheduler-log-reread" }],
      cloud_run: [{ insert_id: "run-log-reread" }],
    });
  });
  it("rejects a final observation without the complete preflighted tests", async () => {
    const { run, recorder } = fixture();
    const tests = await preflightDisclosedRetry(config, run);
    for (const partial of [[], tests.slice(1), [tests[0]!, tests[0]!]])
      await expect(
        observeDisclosedRetry(config, id, negative(), partial, recorder, run),
      ).rejects.toMatchObject({ stage: "historical_tests" });
  });
  it.each([
    ["gh", "/pulls/", "historical_tests"],
    ["gh", "/logs", "historical_log"],
    ["gcloud", "services", "service_revision"],
    ["gcloud", "cloud_scheduler_job", "scheduler_log"],
    ["gcloud", "cloud_run_revision", "request_log"],
  ])(
    "reports a refused %s %s read only as fixed codes",
    async (tool, target, stage) => {
      const secrets = [
        "ghp_fakeSecretToken",
        "ya29.fakeAccessToken",
        "someone.private@gmail.com",
      ];
      for (const [stderr, reason] of [
        [
          "ERROR: (gcloud.logging.read) PERMISSION_DENIED: refused",
          "permission_denied",
        ],
        [
          "gh: Resource not accessible by integration (HTTP 403)",
          "permission_denied",
        ],
        ["the response contains terminal escape sequences", "read_failed"],
      ] as const) {
        const { run: good } = fixture();
        const run: Run = async (file, args) => {
          if (file === tool && args.some((arg) => arg.includes(target)))
            throw Object.assign(
              new Error(`Command failed: ${secrets.join(" ")}`),
              { code: 1, stderr: `${stderr} ${secrets.join(" ")}` },
            );
          return good(file, args);
        };
        const error = await preflightDisclosedRetry(config, run).catch(
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(RetryEvidenceError);
        expect((error as Error).message).toBe(
          `Retry evidence check failed; stage=${stage}; reason=${reason}.`,
        );
        const everything = inspect(error, { showHidden: true, depth: null });
        for (const secret of secrets) expect(everything).not.toContain(secret);
        expect(everything).not.toContain("Command failed");
      }
    },
  );
  it("accepts ANSI output but rejects skipped tests inside a nominally green suite", () => {
    expect(
      verifiedTestLog("\u001b[32m✓\u001b[39m suite.ts (2 tests) 10ms", [
        "suite.ts",
      ]),
    ).toEqual([{ path: "suite.ts", passed: 2 }]);
    expect(() =>
      verifiedTestLog("✓ suite.ts (2 tests | 1 skipped) 10ms", ["suite.ts"]),
    ).toThrow();
  });
  it.each(["revision", "method", "status", "path", "stale", "project"])(
    "rejects unrelated Cloud Run evidence: %s",
    (kind) => {
      const row = cloudLog();
      if (kind === "revision") row.resource.labels.revision_name = "other";
      if (kind === "project") row.resource.labels.project_id = "other";
      if (kind === "method") row.httpRequest.requestMethod = "OPTIONS";
      if (kind === "status") row.httpRequest.status = 200;
      if (kind === "path") row.httpRequest.requestUrl = origin + "/health";
      if (kind === "stale") row.timestamp = "2020-01-01T00:00:00Z";
      expect(() =>
        verifiedRunLogs(
          [row],
          revision,
          origin,
          new Date(Date.now() - 60_000).toISOString(),
          new Date(Date.now() + 1000).toISOString(),
        ),
      ).toThrow();
    },
  );
});
