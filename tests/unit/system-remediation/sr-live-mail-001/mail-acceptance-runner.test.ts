import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MailRunnerInputError,
  mailExecutionErrorMessage,
  main,
  resolveApprovalHandler,
  runMailAcceptance,
  validateMailRunnerInputs,
  type DeliveryReceipt,
  type IssueInvitationResult,
  type MailRunnerConfig,
  type MailRunnerEnv,
} from "../../../e2e/system-remediation/sr-live-mail-001/mail-acceptance-runner";
import { ApprovalProfileError } from "../../../e2e/system-remediation/sr-live-mail-001/approval-profile";
import * as liveProfiles from "../../../e2e/system-remediation/sr-live-mail-001/live-profiles";
import * as mailbox from "../../../e2e/system-remediation/sr-live-mail-001/mailbox-observer";
import {
  RetryEvidenceError,
  retryTestSources,
} from "../../../e2e/system-remediation/sr-live-mail-001/retry-option-a";
import * as retryProfile from "../../../e2e/system-remediation/sr-live-mail-001/retry-profile";
import {
  UatEvidenceRecorder,
  type UatEvidenceBundle,
} from "../../../e2e/system-remediation/shared";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

const VALID_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const POSITIVE_DELIVERY_ID = "11111111-1111-1111-1111-111111111111";
const NEGATIVE_DELIVERY_ID = "99999999-9999-9999-9999-999999999999";

function baseEnv(overrides: Partial<MailRunnerEnv> = {}): MailRunnerEnv {
  return {
    BASE_SHA: VALID_SHA,
    DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
    DRTS_LIVE_MAIL_TENANT_ACTOR_ID: "10000000-0000-0000-0000-000000000901",
    DRTS_CANDIDATE_SHA: VALID_SHA,
    WORKFLOW_SHA: VALID_SHA,
    DRTS_LIVE_MAIL_ALLOWED_TARGETS: "https://api.dev.drts-fleet.example.com",
    DRTS_LIVE_MAIL_API_ORIGIN: "https://api.dev.drts-fleet.example.com",
    DRTS_LIVE_MAIL_TEST_AUTHORIZED: "true",
    DRTS_LIVE_MAIL_ROLE_SESSION_TOKEN: "real-deployment-issued-session-token",
    DRTS_LIVE_MAIL_STEP_UP_REFERENCE: "stepup_real1234",
    DRTS_LIVE_MAIL_TEST_TENANT_ID: "10000000-0000-0000-0000-000000000201",
    DRTS_LIVE_MAIL_AUTHORIZED_RECIPIENT: "unit+invite@gmail.com",
    DRTS_LIVE_MAIL_NON_ALLOWLISTED_RECIPIENT:
      "sr-live-mail-001-negative@reserved.invalid",
    DRTS_LIVE_MAIL_INVITATION_ROLE_CODE: "tenant_viewer",
    ...overrides,
  };
}

function passingIssueResult(
  candidateSha: string,
  deliveryId: string = POSITIVE_DELIVERY_ID,
): IssueInvitationResult {
  return {
    deliveryId,
    invitationId: "22222222-2222-2222-2222-222222222222",
    statusCode: 201,
    deployedCandidateSha: candidateSha,
  };
}

function sentReceipt(): DeliveryReceipt {
  return {
    status: "sent",
    providerMessageId: "queued-as-abc123",
    attempts: 1,
    lastOutcome: "sent",
    errorCode: null,
  };
}

function failedAllowlistReceipt(): DeliveryReceipt {
  return {
    status: "failed",
    providerMessageId: null,
    attempts: 1,
    lastOutcome: "failed",
    errorCode: "SMTP_RECIPIENT_NOT_ALLOWLISTED",
  };
}

// Shared happy-path deps: dispatches on the recipient/deliveryId so a single
// mock pair can answer both the positive and negative phases correctly.
function happyPathDeps(candidateSha: string) {
  const issueInvitation = vi
    .fn()
    .mockImplementation(async (_config: MailRunnerConfig, recipient: string) =>
      recipient === "unit+invite@gmail.com"
        ? passingIssueResult(candidateSha, POSITIVE_DELIVERY_ID)
        : passingIssueResult(candidateSha, NEGATIVE_DELIVERY_ID),
    );
  const pollDeliveryReceipt = vi
    .fn()
    .mockImplementation(
      async (_config: MailRunnerConfig, deliveryId: string) =>
        deliveryId === POSITIVE_DELIVERY_ID
          ? sentReceipt()
          : failedAllowlistReceipt(),
    );
  return { issueInvitation, pollDeliveryReceipt };
}

describe("validateMailRunnerInputs", () => {
  it("accepts a fully valid configuration", () => {
    const config = validateMailRunnerInputs(baseEnv());
    expect(config.candidateSha).toBe(VALID_SHA);
    expect(config.apiOrigin).toBe("https://api.dev.drts-fleet.example.com");
    expect(config.pollTimeoutMs).toBe(60_000);
    expect(config.pollIntervalMs).toBe(3_000);
  });

  it.each([
    "person+approve@workspace-mail.org",
    "person+other@workspace-mail.org",
    "person@workspace-mail.org",
    "person+invite@example.com",
    "person+invite@EXAMPLE.NET",
    "person+invite@sub.example.org",
    "person+invite@fixture-mail.org",
    "person+invite@demo.mail.org",
    "person+invite@workspace.test",
    "person+invite@workspace.invalid",
    "person+invite@workspace.localhost",
    "person+invite@-mail.org",
    "person+invite@bad..org",
    "person+invite@mail.org,other@mail.org",
  ])(
    "rejects an unauthorized alias or placeholder/malformed domain: %s",
    (recipient) => {
      expect(() =>
        validateMailRunnerInputs(
          baseEnv({ DRTS_LIVE_MAIL_AUTHORIZED_RECIPIENT: recipient }),
        ),
      ).toThrow(MailRunnerInputError);
    },
  );

  it("fails closed when DRTS_CANDIDATE_SHA is missing", () => {
    const env = baseEnv({ DRTS_CANDIDATE_SHA: undefined });
    expect(() => validateMailRunnerInputs(env)).toThrow(MailRunnerInputError);
  });

  it("rejects a malformed / non-40-hex candidate SHA (wrong SHA)", () => {
    const env = baseEnv({ DRTS_CANDIDATE_SHA: "not-a-real-sha" });
    expect(() => validateMailRunnerInputs(env)).toThrow(/40-character/);
  });

  it("rejects a target origin outside the explicit allowlist (wrong target)", () => {
    const env = baseEnv({
      DRTS_LIVE_MAIL_API_ORIGIN: "https://attacker.example.com",
    });
    expect(() => validateMailRunnerInputs(env)).toThrow(
      /DRTS_LIVE_MAIL_ALLOWED_TARGETS/,
    );
  });

  it("fails closed when test authorization is absent (absent authorization)", () => {
    const env = baseEnv({ DRTS_LIVE_MAIL_TEST_AUTHORIZED: undefined });
    expect(() => validateMailRunnerInputs(env)).toThrow(
      /DRTS_LIVE_MAIL_TEST_AUTHORIZED must equal "true"/,
    );
  });

  it("fails closed when test authorization is any value other than the literal string true", () => {
    const env = baseEnv({ DRTS_LIVE_MAIL_TEST_AUTHORIZED: "yes" });
    expect(() => validateMailRunnerInputs(env)).toThrow(/must equal "true"/);
  });

  it("fails closed when the role session token is absent (absent authorization)", () => {
    const env = baseEnv({ DRTS_LIVE_MAIL_ROLE_SESSION_TOKEN: undefined });
    expect(() => validateMailRunnerInputs(env)).toThrow(
      /DRTS_LIVE_MAIL_ROLE_SESSION_TOKEN/,
    );
  });

  it("fails closed when the step-up reference is absent (absent authorization)", () => {
    const env = baseEnv({ DRTS_LIVE_MAIL_STEP_UP_REFERENCE: undefined });
    expect(() => validateMailRunnerInputs(env)).toThrow(
      /DRTS_LIVE_MAIL_STEP_UP_REFERENCE/,
    );
  });

  it("rejects a recipient that is not a valid single email address", () => {
    const env = baseEnv({
      DRTS_LIVE_MAIL_AUTHORIZED_RECIPIENT: "not-an-email",
    });
    expect(() => validateMailRunnerInputs(env)).toThrow(/malformed addresses/);
  });

  it("rejects a fixture/demo/example recipient even if syntactically valid (wrong recipient)", () => {
    const env = baseEnv({
      DRTS_LIVE_MAIL_AUTHORIZED_RECIPIENT: "person@example.test",
    });
    expect(() => validateMailRunnerInputs(env)).toThrow(
      /fixture\/demo\/example/,
    );
  });

  it("rejects a malformed non-allowlisted recipient", () => {
    const env = baseEnv({
      DRTS_LIVE_MAIL_NON_ALLOWLISTED_RECIPIENT: "not-an-email",
    });
    expect(() => validateMailRunnerInputs(env)).toThrow(
      /DRTS_LIVE_MAIL_NON_ALLOWLISTED_RECIPIENT/,
    );
  });

  it("rejects a non-integer poll timeout override", () => {
    const env = baseEnv({ DRTS_LIVE_MAIL_POLL_TIMEOUT_MS: "soon" });
    expect(() => validateMailRunnerInputs(env)).toThrow(/positive integer/);
  });
});

describe("runMailAcceptance", () => {
  it("option-A evidence removes only the retry gate, preserving approval and real expiry gates", async () => {
    const config = validateMailRunnerInputs(baseEnv());
    const recorder = new UatEvidenceRecorder({
      taskId: "sr-live-mail-001",
      candidateSha: config.candidateSha,
    });
    const retryEvidence = vi.fn(async () => true);
    const result = await runMailAcceptance(config, {
      ...happyPathDeps(VALID_SHA),
      recorder,
      retryEvidence,
    });
    expect(retryEvidence).toHaveBeenCalledWith(
      NEGATIVE_DELIVERY_ID,
      failedAllowlistReceipt(),
    );
    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toContain("approval");
    expect(result.reasons.join(" ")).toContain(
      "real 24-hour invitation expiry",
    );
    expect(result.reasons.join(" ")).not.toContain("retry");
  });
  it("missing option-A evidence keeps the retry gate closed", async () => {
    const config = validateMailRunnerInputs(baseEnv());
    const recorder = new UatEvidenceRecorder({
      taskId: "sr-live-mail-001",
      candidateSha: config.candidateSha,
    });
    const result = await runMailAcceptance(config, {
      ...happyPathDeps(VALID_SHA),
      recorder,
      retryEvidence: async () => false,
    });
    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toContain("retry option A");
  });
  let recorder: UatEvidenceRecorder;
  let config: MailRunnerConfig;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    config = validateMailRunnerInputs(baseEnv());
    recorder = new UatEvidenceRecorder({
      taskId: "sr-live-mail-001",
      candidateSha: config.candidateSha,
    });
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error(
        "runMailAcceptance must not contact the network directly; use injected deps.",
      );
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("does not claim complete acceptance for a successful transport-only probe", async () => {
    const { issueInvitation, pollDeliveryReceipt } = happyPathDeps(
      config.candidateSha,
    );

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/Acceptance incomplete/);
    expect(issueInvitation).toHaveBeenNthCalledWith(
      1,
      config,
      config.authorizedRecipient,
    );
    expect(issueInvitation).toHaveBeenNthCalledWith(
      2,
      config,
      config.nonAllowlistedRecipient,
    );
    expect(pollDeliveryReceipt).toHaveBeenCalledWith(
      config,
      POSITIVE_DELIVERY_ID,
    );
    expect(pollDeliveryReceipt).toHaveBeenCalledWith(
      config,
      NEGATIVE_DELIVERY_ID,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      result.evidence.unimplementedLiveSurfaces.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("fails when the checked-out workflow SHA does not match the candidate SHA (wrong SHA)", async () => {
    const drifted: MailRunnerConfig = { ...config, workflowSha: OTHER_SHA };
    const { issueInvitation, pollDeliveryReceipt } = happyPathDeps(
      drifted.candidateSha,
    );

    const result = await runMailAcceptance(drifted, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(
      /does not match the requested candidate SHA/,
    );
  });

  it("fails when invitation issuance returns a non-2xx status", async () => {
    const issueInvitation = vi.fn().mockResolvedValue({
      ...passingIssueResult(config.candidateSha),
      statusCode: 403,
    });
    const pollDeliveryReceipt = vi.fn().mockResolvedValue(sentReceipt());

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/HTTP 403/);
    expect(pollDeliveryReceipt).not.toHaveBeenCalled();
  });

  it("fails when the deployed candidate SHA header does not match the requested candidate (wrong target/deploy)", async () => {
    const issueInvitation = vi
      .fn()
      .mockResolvedValue(passingIssueResult(OTHER_SHA));
    const pollDeliveryReceipt = vi.fn().mockResolvedValue(sentReceipt());

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(
      /Deployed candidate SHA header reported/,
    );
  });

  it("fails and skips readback when no deliveryId was ever enqueued (unavailable provider)", async () => {
    const issueInvitation = vi.fn().mockResolvedValue({
      ...passingIssueResult(config.candidateSha),
      deliveryId: null,
    });
    const pollDeliveryReceipt = vi.fn();

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/no deliveryId/);
    expect(pollDeliveryReceipt).not.toHaveBeenCalled();
  });

  it("fails when the delivery never reaches status sent within the poll window (skip cannot pass)", async () => {
    const issueInvitation = vi
      .fn()
      .mockResolvedValue(passingIssueResult(config.candidateSha));
    const pollDeliveryReceipt = vi.fn().mockResolvedValue({
      status: "queued",
      providerMessageId: null,
      attempts: 3,
      lastOutcome: "started",
      errorCode: null,
    });

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/did not reach status "sent"/);
  });

  it("fails when status is failed, never fabricating success (real failure path)", async () => {
    const issueInvitation = vi
      .fn()
      .mockResolvedValue(passingIssueResult(config.candidateSha));
    const pollDeliveryReceipt = vi.fn().mockResolvedValue({
      status: "failed",
      providerMessageId: null,
      attempts: 1,
      lastOutcome: "failed",
      errorCode: "SMTP_SEND_FAILED",
    });

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/last observed status: "failed"/);
  });

  it("fails when status is sent but no providerMessageId was captured (cannot prove real receipt)", async () => {
    const issueInvitation = vi
      .fn()
      .mockResolvedValue(passingIssueResult(config.candidateSha));
    const pollDeliveryReceipt = vi.fn().mockResolvedValue({
      status: "sent",
      providerMessageId: null,
      attempts: 1,
      lastOutcome: "sent",
      errorCode: null,
    });

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(/no providerMessageId/);
  });

  it("fails when the negative-path recipient is unexpectedly accepted as sent (allowlist gate bypassed)", async () => {
    const { issueInvitation } = happyPathDeps(config.candidateSha);
    const pollDeliveryReceipt = vi.fn().mockResolvedValue(sentReceipt());

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(
      /did not reach status "failed".*allowlist gate must reject/,
    );
  });

  it("fails when the negative-path delivery fails for a different reason than the allowlist gate", async () => {
    const { issueInvitation } = happyPathDeps(config.candidateSha);
    const pollDeliveryReceipt = vi
      .fn()
      .mockImplementation(
        async (_config: MailRunnerConfig, deliveryId: string) =>
          deliveryId === POSITIVE_DELIVERY_ID
            ? sentReceipt()
            : {
                status: "failed",
                providerMessageId: null,
                attempts: 1,
                lastOutcome: "failed",
                errorCode: "SMTP_SEND_FAILED",
              },
      );

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    expect(result.status).toBe("failed");
    expect(result.reasons.join(" ")).toMatch(
      /expected "SMTP_RECIPIENT_NOT_ALLOWLISTED"/,
    );
  });

  it("records redacted evidence and never leaks the raw role session token into evidence", async () => {
    const secretToken = config.roleSessionToken;
    const { pollDeliveryReceipt } = happyPathDeps(config.candidateSha);
    const issueInvitation = vi
      .fn()
      .mockImplementation(async (cfg: MailRunnerConfig, recipient: string) => {
        // Simulate a buggy transport that echoed the bearer token into a log line
        // captured as part of the result -- evidence must still redact it.
        recorder.recordConsole(
          "info",
          `Authorization: Bearer ${cfg.roleSessionToken}`,
        );
        return recipient === cfg.authorizedRecipient
          ? passingIssueResult(cfg.candidateSha, POSITIVE_DELIVERY_ID)
          : passingIssueResult(cfg.candidateSha, NEGATIVE_DELIVERY_ID);
      });

    const result = await runMailAcceptance(config, {
      issueInvitation,
      pollDeliveryReceipt,
      recorder,
    });

    const serialized = JSON.stringify(result.evidence);
    expect(serialized).not.toContain(secretToken);
  });

  it("fails the overall run when any approval notification email is missing", async () => {
    const { issueInvitation, pollDeliveryReceipt } = happyPathDeps(
      config.candidateSha,
    );
    await expect(
      runMailAcceptance(config, {
        issueInvitation,
        pollDeliveryReceipt,
        observeMailbox: async () => ({ matched_content: true }),
        lifecycle: async () => {},
        approval: async () => {
          throw new Error("Missing approval notification");
        },
        expiryVerified: true,
        retryVerified: true,
        recorder,
      }),
    ).rejects.toThrow(/Missing approval notification/);
  });
});

describe("approval handler routing and safe stage errors", () => {
  it("observes an existing approval_request_id when provided and self-provisions when omitted", async () => {
    const config = validateMailRunnerInputs(baseEnv());
    const recorder = new UatEvidenceRecorder({
      taskId: "sr-live-mail-001",
      baseSha: config.baseSha,
    });
    const observeApprovalFn = vi.fn(async () => {});
    const runSelfProvisionedApprovalFn = vi.fn(
      async () => "approval-request-self",
    );

    const observeHandler = resolveApprovalHandler(
      config,
      {
        DRTS_LIVE_MAIL_APPROVAL_REQUEST_ID:
          "approval-request-00000000-0000-0000-0000-000000000003",
      },
      recorder,
      { observeApprovalFn, runSelfProvisionedApprovalFn },
    );
    await observeHandler();
    expect(observeApprovalFn).toHaveBeenCalledWith(
      config,
      "approval-request-00000000-0000-0000-0000-000000000003",
      recorder,
    );
    expect(runSelfProvisionedApprovalFn).not.toHaveBeenCalled();

    const selfHandler = resolveApprovalHandler(config, {}, recorder, {
      observeApprovalFn,
      runSelfProvisionedApprovalFn,
    });
    await selfHandler();
    expect(runSelfProvisionedApprovalFn).toHaveBeenCalledWith(config, recorder);
  });

  it("maps ApprovalProfileError to fixed stage strings without leaking mutable messages", () => {
    const valid = new ApprovalProfileError("approval_decide");
    expect(mailExecutionErrorMessage(valid)).toBe(
      "Self-provisioned approval failed; stage=approval_decide.",
    );
    const tampered = new ApprovalProfileError("secret-leak-stage");
    tampered.message = "bearer SUPER_SECRET";
    expect(mailExecutionErrorMessage(tampered)).toBe(
      "Self-provisioned approval failed; stage=approval_profile_failed.",
    );
  });

  it("maps RetryEvidenceError to fixed codes without leaking mutable messages", () => {
    const valid = new RetryEvidenceError("scheduler_log", "permission_denied");
    valid.message = "bearer SUPER_SECRET";
    expect(mailExecutionErrorMessage(valid)).toBe(
      "Retry evidence check failed; stage=scheduler_log; reason=permission_denied.",
    );
    expect(
      mailExecutionErrorMessage(
        new RetryEvidenceError("secret-leak-stage", "secret-leak-reason"),
      ),
    ).toBe(
      "Retry evidence check failed; stage=retry_evidence_failed; reason=read_failed.",
    );
  });
});

describe("hosted run order around the only expired invitation", () => {
  const expiryUserId = "tenant_user_00000000-0000-0000-0000-000000000001";
  const expiryDeliveryId = "00000000-0000-0000-0000-000000000002";
  const retryDeliveryId = "00000000-0000-0000-0000-000000000003";
  const requestId = "approval-request-00000000-0000-0000-0000-000000000004";
  const origin = "https://api.dev.drts-fleet.example.com";
  const revision = "drts-dev-api-00001-abc";
  const secrets = [
    "ghp_fakeSecretToken",
    "ya29.fakeAccessToken",
    "someone.private@gmail.com",
    "real-deployment-issued-session-token",
  ];
  /** Every external action in the order the runner performed it. */
  let events: string[];
  let directory: string;
  let exitCode: typeof process.exitCode;
  let output: string[];

  const reads = {
    historical: ["pulls", "ancestry", "run", "job", "log"],
    live: ["service", "revision", "scheduler", "requests"],
  };
  const preflight = [
    ...reads.historical,
    ...reads.historical,
    ...reads.live,
  ].map((name) => `read ${name}`);

  function readName(file: string, args: string[]) {
    const target = args.join(" ");
    if (file === "git") return "ancestry";
    if (target.includes("/pulls/")) return "pulls";
    if (target.includes("/logs")) return "log";
    if (target.includes("/runs/")) return "run";
    if (target.includes("/jobs/")) return "job";
    if (target.startsWith("run services describe")) return "service";
    if (target.startsWith("run revisions describe")) return "revision";
    if (target.includes("cloud_scheduler_job")) return "scheduler";
    if (target.includes("cloud_run_revision")) return "requests";
    throw new Error(`Unexpected command: ${file} ${target}`);
  }
  /** Fakes only the gh, git and gcloud processes. `round` counts live reads. */
  function answer(name: string, args: string[], round: number) {
    const labels = {
      project_id: "drts-dev-devcc-20260825",
      location: "us-central1",
    };
    const timestamp = new Date(Date.now() - 1000).toISOString();
    const source = retryTestSources.find((row) =>
      [row.pr, row.run, row.job].some((number) =>
        args[1]?.includes(`/${number}`),
      ),
    )!;
    switch (name) {
      case "ancestry":
        return "";
      case "pulls":
        return JSON.stringify({
          merged: true,
          head: { sha: source.sha },
          merge_commit_sha: source.merge,
          base: { ref: "dev" },
        });
      case "run":
      case "job":
        return JSON.stringify({
          head_sha: source.sha,
          run_id: source.run,
          status: "completed",
          conclusion: "success",
        });
      case "log":
        return source.suites
          .map((suite) => `\u001b[32m✓\u001b[39m ${suite} (2 tests) 10ms`)
          .join("\n");
      case "service":
        return JSON.stringify({
          status: { traffic: [{ percent: 100, revisionName: revision }] },
        });
      case "revision":
        return JSON.stringify({
          metadata: {
            creationTimestamp: new Date(Date.now() - 60_000).toISOString(),
          },
          spec: {
            containers: [
              { env: [{ name: "DRTS_CANDIDATE_SHA", value: VALID_SHA }] },
            ],
          },
        });
      case "scheduler":
        return JSON.stringify([
          {
            insertId: `scheduler-round-${round}`,
            timestamp,
            resource: {
              labels: { ...labels, job_id: "drts-dev-mail-outbox-drain" },
            },
            jsonPayload: {
              "@type":
                "type.googleapis.com/google.cloud.scheduler.logging.AttemptFinished",
              status: "OK",
            },
          },
        ]);
      default:
        return JSON.stringify([
          {
            insertId: `requests-round-${round}`,
            timestamp,
            resource: {
              type: "cloud_run_revision",
              labels: {
                ...labels,
                service_name: "drts-dev-api",
                revision_name: revision,
              },
            },
            httpRequest: {
              status: 201,
              requestMethod: "POST",
              requestUrl: `${origin}/api/internal/scheduled-tasks/mail-outbox/drain`,
            },
          },
        ]);
    }
  }
  function commands(
    broken?: (name: string, round: number) => string | Error | undefined,
  ) {
    const seen = new Map<string, number>();
    vi.mocked(execFile).mockImplementation(((
      file: string,
      args: string[],
      _options: unknown,
      done: (error: Error | null, result?: { stdout: string }) => void,
    ) => {
      const name = readName(file, args);
      events.push(`read ${name}`);
      const round = (seen.get(name) ?? 0) + 1;
      seen.set(name, round);
      const refused =
        name === "log" && !args.includes("--allow-escape-sequences")
          ? new Error("the response contains terminal escape sequences")
          : broken?.(name, round);
      if (refused instanceof Error) done(refused);
      else done(null, { stdout: refused ?? answer(name, args, round) });
    }) as unknown as typeof execFile);
  }
  function api(respond: (path: string) => unknown = () => undefined) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      events.push(`${init?.method ?? "GET"} ${path}`);
      const data = path === "/health" ? {} : respond(path);
      return new Response(JSON.stringify({ data }), {
        status: data === undefined ? 500 : 200,
        headers: { "x-drts-candidate-sha": VALID_SHA },
      });
    });
  }
  function receipt(deliveryId: string) {
    const rejected = deliveryId === NEGATIVE_DELIVERY_ID;
    return {
      delivery_id: deliveryId,
      tenant_id: "10000000-0000-0000-0000-000000000201",
      status: rejected ? "failed" : "sent",
      attempts: [
        rejected
          ? {
              outcome: "failed",
              retryable: false,
              error_code: "SMTP_RECIPIENT_NOT_ALLOWLISTED",
              acknowledgement: null,
            }
          : {
              outcome: "sent",
              acknowledgement: { provider_message_id: "queued-as-abc123" },
            },
      ],
    };
  }
  /** Every surface other than retry succeeds, so main() reaches its last step. */
  function otherSurfacesPass() {
    api((path) =>
      path.includes("/mail-deliveries/")
        ? receipt(path.split("/").at(-1)!)
        : undefined,
    );
    const step =
      <T>(name: string, value: T) =>
      async () => {
        events.push(name);
        return value;
      };
    vi.spyOn(liveProfiles, "verifyExpiredInvitation").mockImplementation(
      step("expiry probe", true),
    );
    vi.spyOn(liveProfiles, "prepareTaskInvitation").mockImplementation(
      async (config, recipient) => {
        const authorized = recipient === config.authorizedRecipient;
        events.push(authorized ? "invite authorized" : "invite negative");
        return passingIssueResult(
          VALID_SHA,
          authorized ? POSITIVE_DELIVERY_ID : NEGATIVE_DELIVERY_ID,
        );
      },
    );
    vi.spyOn(liveProfiles, "exerciseInvitationLifecycle").mockImplementation(
      step("lifecycle", undefined),
    );
    vi.spyOn(liveProfiles, "observeApproval").mockImplementation(
      step("approval", undefined),
    );
    vi.spyOn(mailbox, "observeInvitationMailbox").mockImplementation(
      step("mailbox", { matched_content: true }),
    );
  }
  async function hostedRun(env: MailRunnerEnv = {}) {
    const path = join(directory, "evidence-mail.json");
    for (const [key, value] of Object.entries({
      ...baseEnv(),
      GITHUB_ACTIONS: "true",
      CANDIDATE_SHA: VALID_SHA,
      DRTS_LIVE_MAIL_EVIDENCE_PATH: path,
      DRTS_LIVE_MAIL_APPROVAL_REQUEST_ID: requestId,
      DRTS_LIVE_MAIL_EXPIRY_USER_ID: expiryUserId,
      DRTS_LIVE_MAIL_EXPIRY_DELIVERY_ID: expiryDeliveryId,
      DRTS_LIVE_MAIL_RETRY_DELIVERY_ID: "",
      ...env,
    }))
      vi.stubEnv(key, value);
    await main();
    const file = readFileSync(path, "utf8");
    for (const secret of secrets)
      expect(file + output.join("\n")).not.toContain(secret);
    return JSON.parse(file) as UatEvidenceBundle;
  }

  beforeEach(() => {
    events = [];
    output = [];
    directory = mkdtempSync(join(tmpdir(), "sr-live-mail-001-main-"));
    exitCode = process.exitCode;
    for (const level of ["log", "error"] as const)
      vi.spyOn(console, level).mockImplementation((...parts) => {
        output.push(parts.join(" "));
      });
  });
  afterEach(() => {
    process.exitCode = exitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.mocked(execFile).mockReset();
    rmSync(directory, { recursive: true, force: true });
  });

  it("reads all retry evidence before the real expiry probe sends its first request", async () => {
    commands();
    api();
    const evidence = await hostedRun();
    expect(events).toEqual([
      "GET /health",
      ...preflight,
      "GET /api/tenant/users",
    ]);
    expect(evidence.status).toBe("failed");
  });

  it.each([
    ["pulls", "historical_tests"],
    ["log", "historical_log"],
    ["service", "service_revision"],
    ["revision", "service_revision"],
    ["scheduler", "scheduler_log"],
    ["requests", "request_log"],
  ])(
    "stops before any revoke, resend or mail when the %s read is refused",
    async (name, stage) => {
      const observeMailbox = vi.spyOn(mailbox, "observeMailbox");
      commands((current) =>
        current === name
          ? Object.assign(new Error(`Command failed: ${secrets.join(" ")}`), {
              code: 1,
              stderr: `PERMISSION_DENIED: ${secrets.join(" ")}`,
            })
          : undefined,
      );
      api();
      const evidence = await hostedRun();
      expect(events.filter((event) => !event.startsWith("read "))).toEqual([
        "GET /health",
      ]);
      expect(events.at(-1)).toBe(`read ${name}`);
      expect(observeMailbox).not.toHaveBeenCalled();
      expect(evidence.status).toBe("failed");
      expect(evidence.httpCalls).toEqual([]);
      expect(evidence.errors.map((entry) => entry.message)).toEqual([
        `Retry evidence check failed; stage=${stage}; reason=permission_denied.`,
      ]);
      expect(process.exitCode).toBe(1);
    },
  );

  it.each([
    ["scheduler", "scheduler_log"],
    ["requests", "request_log"],
  ])(
    "stops before any revoke, resend or mail when there are no %s entries",
    async (name, stage) => {
      commands((current) => (current === name ? "[]" : undefined));
      api();
      const evidence = await hostedRun();
      expect(events.filter((event) => !event.startsWith("read "))).toEqual([
        "GET /health",
      ]);
      expect(evidence.errors.map((entry) => entry.message)).toEqual([
        `Retry evidence check failed; stage=${stage}; reason=evidence_rejected.`,
      ]);
    },
  );

  it("reads the live logs again after the rejected delivery and records that second read", async () => {
    commands();
    otherSurfacesPass();
    const evidence = await hostedRun();
    expect(events).toEqual([
      "GET /health",
      ...preflight,
      "expiry probe",
      "invite authorized",
      `GET /api/tenant/mail-deliveries/${POSITIVE_DELIVERY_ID}`,
      "mailbox",
      "lifecycle",
      "approval",
      "invite negative",
      `GET /api/tenant/mail-deliveries/${NEGATIVE_DELIVERY_ID}`,
      ...reads.live.map((name) => `read ${name}`),
    ]);
    expect(evidence.errors).toEqual([]);
    expect(evidence.status).toBe("passed");
    expect(process.exitCode).toBe(0);
    expect(
      evidence.trackedResources.find((entry) => entry.type === "retry_option_a")
        ?.metadata,
    ).toMatchObject({
      live_retryable_failure_observed: false,
      tests: retryTestSources.map((source) => ({ merge_sha: source.merge })),
      scheduler: [{ insert_id: "scheduler-round-2" }],
      cloud_run: [{ insert_id: "requests-round-2" }],
    });
  });

  it("fails when the second live read is unusable even though the preflight passed", async () => {
    commands((name, round) =>
      name === "scheduler" && round === 2 ? "[]" : undefined,
    );
    otherSurfacesPass();
    const evidence = await hostedRun();
    expect(evidence.status).toBe("failed");
    expect(evidence.errors.map((entry) => entry.message)).toEqual([
      "Retry evidence check failed; stage=scheduler_log; reason=evidence_rejected.",
    ]);
    expect(evidence.trackedResources.map((entry) => entry.type)).not.toContain(
      "retry_option_a",
    );
  });

  it("keeps a supplied retry_delivery_id on the background retry observation", async () => {
    commands();
    otherSurfacesPass();
    const observe = vi
      .spyOn(retryProfile, "observeBackgroundRetry")
      .mockImplementation(async () => {
        events.push("background retry");
        return true;
      });
    const evidence = await hostedRun({
      DRTS_LIVE_MAIL_RETRY_DELIVERY_ID: retryDeliveryId,
    });
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({ candidateSha: VALID_SHA }),
      retryDeliveryId,
      expect.any(UatEvidenceRecorder),
    );
    expect(events.slice(0, 3)).toEqual([
      "GET /health",
      "background retry",
      "expiry probe",
    ]);
    expect(events.some((event) => event.startsWith("read "))).toBe(false);
    expect(evidence.status).toBe("passed");
    expect(evidence.trackedResources.map((entry) => entry.type)).not.toContain(
      "retry_option_a",
    );
  });
});
