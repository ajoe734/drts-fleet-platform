import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Browser } from "@playwright/test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  LiveJourneyError,
  askMailboxHelper,
  createDeploymentReader,
  createLiveApi,
  createLiveBrowser,
  createLiveMailbox,
  findEvidenceLeaks,
  liveOrigin,
  readServingRevision,
  runLiveCommand,
  type LiveReplacements,
  type LiveService,
} from "../../e2e/agency-portal-business/shared-dev-password-journey-live";
import type {
  JourneyPortal,
  JourneyReceipt,
  PortalSession,
} from "../../e2e/agency-portal-business/shared-dev-password-journey";
import { SIMULATED_AUTHENTICATOR_DEVICE_LABEL } from "../../e2e/agency-portal-business/totp-authenticator-fixture";

const root = path.resolve(__dirname, "../../..");
const helperPath = path.join(
  root,
  "tests/e2e/agency-portal-business/shared-dev-journey-mailbox.py",
);
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const MAILBOX = "journey.box@mail.drts.test";
const alias = (tag: string) => `journey.box+${tag}@mail.drts.test`;
const TENANT_SUBJECT = "You're invited to join your DRTS tenant workspace";
const RESET_SUBJECT = "Reset your DRTS password";
const SUBJECTS = [
  TENANT_SUBJECT,
  "DRTS regulatory portal invitation",
  "DRTS Fleet partner portal invitation",
  RESET_SUBJECT,
];

const temporary: string[] = [];
function temporaryDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), "pwd-journey-live-"));
  temporary.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporary.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Mailbox helper: matching rules
// ---------------------------------------------------------------------------

interface FakeMail {
  uid: number;
  to: string;
  subject: string;
  body: string;
}

/**
 * Runs the helper's own observe() against a stand-in IMAP server. Its search
 * returns every mail, which is looser than any real server, so only the
 * helper's own checks can refuse one.
 */
const OBSERVE_DRIVER = String.raw`
import importlib.util, json, sys
from email.message import EmailMessage
spec = importlib.util.spec_from_file_location("helper", sys.argv[1])
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
request = json.load(sys.stdin)
commands = []

class Client:
    def list(self, *_):
        return "OK", [b'(\\HasNoChildren) "/" "INBOX"', b'(\\HasNoChildren \\All) "/" "[Gmail]/All Mail"']
    def select(self, name, readonly=False):
        commands.append(["select", name.decode(), readonly])
        return "OK", [b"1"]
    def uid(self, command, *args):
        commands.append([command, *[a.decode() if isinstance(a, bytes) else a for a in args]])
        if command == "search":
            return "OK", [b" ".join(str(m["uid"]).encode() for m in request["mails"])]
        mail = next(m for m in request["mails"] if str(m["uid"]).encode() == args[0])
        message = EmailMessage()
        message["To"] = mail["to"]
        message["Subject"] = mail["subject"]
        message.set_content(mail["body"])
        return "OK", [(b"1", message.as_bytes()), b")"]

now = [0.0]
def sleep(seconds):
    now[0] += seconds
try:
    if request.get("baseline"):
        result = helper.baseline_uid(Client())
    else:
        result = helper.observe(
            Client(), request["recipient"], request["subject"], request["min_uid"], 4,
            request.get("expected_expires_at"), clock=lambda: now[0], sleep=sleep)
    print(json.dumps({"result": result, "commands": commands}))
except helper.MailboxObservationError as error:
    print(json.dumps({"stage": error.stage, "commands": commands}))
`;

function observe(request: {
  mails: FakeMail[];
  recipient?: string;
  subject?: string;
  min_uid?: number;
  expected_expires_at?: string;
  baseline?: boolean;
}) {
  const run = spawnSync("python3", ["-B", "-c", OBSERVE_DRIVER, helperPath], {
    encoding: "utf8",
    timeout: 20_000,
    input: JSON.stringify({
      recipient: alias("pwd-tenant"),
      subject: RESET_SUBJECT,
      min_uid: 100,
      ...request,
    }),
  });
  expect(run.stderr).toBe("");
  return JSON.parse(run.stdout) as {
    result?: Record<string, unknown> | number;
    stage?: string;
    commands: (string | boolean)[][];
  };
}

const LINK = "https://portal.example.test/x?token=prt_syntheticvalue0001";
const EXPIRES_AT = "2026-12-24T01:02:03.456Z";
const mailBody = (subject: string, expiresAt = EXPIRES_AT) =>
  subject === RESET_SUBJECT
    ? `Hello,\n\nPRIVATE-SENTENCE\nReset your password: ${LINK}\nThis link expires at ${expiresAt}.\n`
    : `Hello,\n\nPRIVATE-SENTENCE\nAccept your invitation: ${LINK}\nThis invitation expires at ${expiresAt}.\n`;
const mail = (change: Partial<FakeMail> = {}): FakeMail => {
  const subject = change.subject ?? RESET_SUBJECT;
  return {
    uid: 101,
    to: alias("pwd-tenant"),
    subject,
    body: mailBody(subject),
    ...change,
  };
};

describe("mailbox helper: which mail it accepts", () => {
  it.each(SUBJECTS)("returns the link lines of a new %s mail", (subject) => {
    const invitation = subject !== RESET_SUBJECT;
    const { result, commands } = observe({
      mails: [mail({ subject })],
      subject,
      ...(invitation ? { expected_expires_at: EXPIRES_AT } : {}),
    });
    expect(result).toEqual({
      uid: 101,
      recipients: [alias("pwd-tenant")],
      subject,
      link: LINK,
      ...(invitation ? { expires_at: EXPIRES_AT } : {}),
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE-SENTENCE");
    // Read-only folder, and a fetch that leaves the mail unread.
    expect(commands[0]).toEqual(["select", '"[Gmail]/All Mail"', true]);
    expect(commands.at(-1)).toEqual(["fetch", "101", "(BODY.PEEK[])"]);
  });

  it.each<[string, Partial<FakeMail>]>([
    ["another alias", { to: alias("pwd-agency") }],
    ["a longer alias", { to: alias("pwd-tenant-2") }],
    ["the mailbox itself", { to: MAILBOX }],
    ["a second recipient", { to: `${alias("pwd-tenant")}, x@y.test` }],
    [
      "the address only as a display name",
      { to: `"${alias("pwd-tenant")}" <other@mail.drts.test>` },
    ],
    ["the baseline UID", { uid: 100 }],
    ["an older UID", { uid: 7 }],
    ["the reset confirmation", { subject: "Your DRTS password was reset" }],
    ["a forwarded subject", { subject: `Fwd: ${RESET_SUBJECT}` }],
    ["an invitation subject", { subject: TENANT_SUBJECT }],
  ])("does not accept mail with %s", (_name, change) => {
    const answer = observe({ mails: [mail(change)] });
    expect(answer.stage).toBe("message_not_found_before_deadline");
    expect(answer.result).toBeUndefined();
  });

  it("passes over wrong mail and an earlier invitation, then returns the right one", () => {
    const { result } = observe({
      subject: TENANT_SUBJECT,
      // The same instant in another notation is still the same invitation.
      expected_expires_at: "2026-12-24T01:02:03.456+00:00",
      mails: [
        mail({ uid: 105, subject: TENANT_SUBJECT }),
        mail({ uid: 101, subject: TENANT_SUBJECT, to: alias("pwd-fleet") }),
        mail({
          uid: 102,
          subject: TENANT_SUBJECT,
          body: mailBody(TENANT_SUBJECT, "2026-12-23T01:02:03.456Z"),
        }),
      ],
    });
    expect(result).toMatchObject({ uid: 105 });
  });

  it("stops when the matching mail has no single link", () => {
    for (const body of [
      "Hello\n",
      `Reset your password: ${LINK}\nReset your password: ${LINK}\n`,
    ])
      expect(observe({ mails: [mail({ body })] }).stage).toBe(
        "content_mismatch",
      );
  });

  it("reads the baseline as the highest UID", () => {
    expect(
      observe({
        baseline: true,
        mails: [mail({ uid: 9 }), mail({ uid: 130 }), mail({ uid: 41 })],
      }).result,
    ).toBe(130);
    expect(observe({ baseline: true, mails: [] }).result).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Mailbox helper: program
// ---------------------------------------------------------------------------

/** A `gcloud` that serves test values and never leaves the machine. */
function fakeGcloud(
  options: {
    allowlist?: string;
    mounted?: string;
    versionCreatedAt?: string;
  } = {},
) {
  const directory = temporaryDirectory();
  const file = (name: string, content: string) =>
    writeFileSync(path.join(directory, name), content);
  file(
    "allowlist",
    options.allowlist ??
      ["pwd-tenant", "pwd-agency", "pwd-fleet"].map(alias).join(", "),
  );
  file(
    "revision.json",
    JSON.stringify({
      metadata: { creationTimestamp: "2026-12-20T10:00:00.000000Z" },
      spec: {
        containers: [
          {
            env: [
              {
                name: "REMOTE_SMTP_RECIPIENT_ALLOWLIST",
                valueFrom: {
                  secretKeyRef: {
                    name: "drts-dev-smtp-recipient-allowlist",
                    key: options.mounted ?? "latest",
                  },
                },
              },
            ],
          },
        ],
      },
    }),
  );
  file(
    "version.json",
    JSON.stringify({
      name: "projects/1/secrets/drts-dev-smtp-recipient-allowlist/versions/3",
      state: "ENABLED",
      createTime: options.versionCreatedAt ?? "2026-12-19T10:00:00.123456789Z",
    }),
  );
  file(
    "gcloud",
    `#!/bin/sh
cd "$(dirname "$0")"
case "$*" in
  *"--secret=drts-dev-smtp-username"*) echo "${MAILBOX}" ;;
  *"--secret=drts-dev-smtp-password"*) echo "synthetic-mailbox-password" ;;
  *"--secret=drts-dev-smtp-from-email"*) echo "sender@mail.drts.test" ;;
  "run revisions describe drts-dev-api-00042-abc "*) cat revision.json ;;
  "secrets versions describe "*) cat version.json ;;
  "secrets versions access 3 --secret=drts-dev-smtp-recipient-allowlist "*) cat allowlist ;;
  *) echo "unexpected call" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(path.join(directory, "gcloud"), 0o755);
  return directory;
}

function runHelper(
  request: unknown,
  options: { gcloud?: string; env?: Record<string, string> } = {},
) {
  const gcloud = options.gcloud ?? fakeGcloud();
  const run = spawnSync("python3", ["-B", helperPath], {
    encoding: "utf8",
    timeout: 20_000,
    input: JSON.stringify(request),
    env: {
      PATH: `${gcloud}:${process.env.PATH}`,
      GITHUB_ACTIONS: "true",
      DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
      ...options.env,
    },
  });
  return {
    status: run.status,
    answer: JSON.parse(run.stdout) as unknown,
    printed: run.stdout + run.stderr,
  };
}

const resolveRequest = {
  mode: "resolve",
  revision: "drts-dev-api-00042-abc",
  aliases: { tenant: "pwd-tenant", agency: "pwd-agency", fleet: "pwd-fleet" },
};
const observeRequest = {
  mode: "observe",
  recipient: alias("pwd-tenant"),
  subject: RESET_SUBJECT,
  min_uid: 100,
  timeout_seconds: 5,
};

describe("mailbox helper: requests", () => {
  it("turns alias tags into addresses the serving revision allows", () => {
    expect(runHelper(resolveRequest)).toMatchObject({
      status: 0,
      answer: {
        mailbox: MAILBOX,
        recipients: {
          tenant: alias("pwd-tenant"),
          agency: alias("pwd-agency"),
          fleet: alias("pwd-fleet"),
        },
      },
    });
  });

  it.each([
    ["the other flows' aliases", [MAILBOX, alias("invite"), alias("approve")]],
    ["only a whole-domain rule", ["mail.drts.test"]],
  ])("names missing alias tags, not addresses, with %s", (_name, entries) => {
    const { status, answer, printed } = runHelper(resolveRequest, {
      gcloud: fakeGcloud({ allowlist: entries.join(",") }),
    });
    expect(status).toBe(1);
    expect(answer).toEqual({
      error: {
        stage: "recipients_not_allowlisted",
        missing_aliases: ["pwd-agency", "pwd-fleet", "pwd-tenant"],
      },
    });
    expect(printed).not.toContain("@");
  });

  it("refuses an allowlist version that the running revision has not loaded", () => {
    expect(
      runHelper(resolveRequest, {
        gcloud: fakeGcloud({ versionCreatedAt: "2026-12-21T10:00:00Z" }),
      }).answer,
    ).toEqual({ error: { stage: "allowlist_newer_than_revision" } });
  });

  it.each<[string, Record<string, unknown>]>([
    ["another workflow's alias", { recipient: alias("invite") }],
    ["the mailbox itself", { recipient: MAILBOX }],
    ["another mailbox", { recipient: "other+pwd-tenant@mail.drts.test" }],
    ["another domain", { recipient: "journey.box+pwd-tenant@evil.test" }],
    ["two addresses", { recipient: `${alias("pwd-tenant")},x@y.test` }],
    ["no recipient", { recipient: undefined }],
    [
      "a subject outside the journey",
      { subject: "Your DRTS password was reset" },
    ],
    ["no baseline", { min_uid: undefined }],
    ["a negative baseline", { min_uid: -1 }],
    ["an unlimited wait", { timeout_seconds: 9_999 }],
    ["an invitation without its expiry", { subject: TENANT_SUBJECT }],
    ["an unknown mode", { mode: "list" }],
  ])("refuses %s before it opens the mailbox", (_name, change) => {
    const { status, answer, printed } = runHelper({
      ...observeRequest,
      ...change,
    });
    expect(status).toBe(1);
    expect(answer).toEqual({ error: { stage: "mailbox_preflight_failed" } });
    expect(printed).not.toContain("@");
  });

  it("runs only in the hosted workflow, for the shared dev project", () => {
    for (const env of [
      { GITHUB_ACTIONS: "" },
      { DEV_GCP_PROJECT_ID: "nodal-alloy-503700-s3" },
    ])
      expect(runHelper(resolveRequest, { env }).answer).toEqual({
        error: { stage: "mailbox_preflight_failed" },
      });
  });
});

describe("mailbox part", () => {
  const python = (code: string): [string, ...string[]] => [
    "python3",
    "-c",
    code,
  ];

  it("stops a helper that does not answer in time", async () => {
    const started = Date.now();
    await expect(
      askMailboxHelper(
        {},
        400,
        // Its own child keeps the output open after the helper is killed.
        python("import subprocess; subprocess.run(['sleep', '15'])"),
      ),
    ).rejects.toMatchObject({ stage: "mailbox_helper_timeout" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("passes on the stage and nothing else the helper wrote", async () => {
    const noise = `import sys; sys.stderr.write("${MAILBOX}")`;
    await expect(
      askMailboxHelper(
        {},
        10_000,
        python(
          `${noise}; print('{"error": {"stage": "imap_login_failed"}}'); sys.exit(1)`,
        ),
      ),
    ).rejects.toMatchObject({ stage: "imap_login_failed", missingAliases: [] });
    const unreadable = await askMailboxHelper(
      {},
      10_000,
      python(`${noise}; print("${MAILBOX}")`),
    ).catch((error: unknown) => error);
    expect(unreadable).toMatchObject({
      stage: "mailbox_helper_invalid_answer",
    });
    expect(String(unreadable)).not.toContain("@");
    await expect(
      askMailboxHelper({}, 10_000, ["/nonexistent-helper"]),
    ).rejects.toMatchObject({ stage: "mailbox_helper_unavailable" });
  });

  it("asks for one exact recipient, subject and UID, and rebuilds the two mail kinds", async () => {
    const asked: Record<string, unknown>[] = [];
    const mailbox = createLiveMailbox(async (request) => {
      asked.push(request);
      if (request.mode === "baseline") return { baseline_uid: 41 };
      return {
        uid: 42,
        recipients: [request.recipient],
        subject: request.subject,
        link: LINK,
        ...(request.expected_expires_at ? { expires_at: EXPIRES_AT } : {}),
      };
    });
    expect(mailbox.provenance).toBe("test_double");
    expect(createLiveMailbox().provenance).toBe("live");
    expect(await mailbox.baselineUid()).toBe(41);
    const request = {
      recipient: alias("pwd-tenant"),
      afterUid: 41,
      timeoutMs: 90_000,
    };
    expect(
      await mailbox.waitForMail({
        ...request,
        subject: TENANT_SUBJECT,
        expectedExpiresAt: EXPIRES_AT,
      }),
    ).toEqual({
      uid: 42,
      recipients: [alias("pwd-tenant")],
      subject: TENANT_SUBJECT,
      body: `Accept your invitation: ${LINK}\nThis invitation expires at ${EXPIRES_AT}.\n`,
    });
    expect(
      (await mailbox.waitForMail({ ...request, subject: RESET_SUBJECT }))!.body,
    ).toBe(`Reset your password: ${LINK}\n`);
    expect(asked[1]).toEqual({
      mode: "observe",
      recipient: alias("pwd-tenant"),
      subject: TENANT_SUBJECT,
      min_uid: 41,
      timeout_seconds: 90,
      expected_expires_at: EXPIRES_AT,
    });
  });
});

// ---------------------------------------------------------------------------
// Deployment reader
// ---------------------------------------------------------------------------

function serviceMetadata(
  service: LiveService,
  sha = SHA,
  revisionSuffix = "00042-abc",
) {
  const host = new URL(liveOrigin(service)).hostname;
  const revision = `${host.replace(/-r6ykdme3wa-uc\.a\.run\.app$/, "")}-${revisionSuffix}`;
  return {
    metadata: { annotations: {} as Record<string, string> },
    spec: {
      template: {
        spec: {
          containers: [{ env: [{ name: "DRTS_CANDIDATE_SHA", value: sha }] }],
        },
      },
    },
    status: {
      url: `https://${host}`,
      latestReadyRevisionName: revision,
      latestCreatedRevisionName: revision,
      traffic: [{ revisionName: revision, percent: 100 }] as Record<
        string,
        unknown
      >[],
    },
  };
}

describe("deployment part", () => {
  it("reads the serving revision and its SHA", async () => {
    const reader = createDeploymentReader(async () =>
      serviceMetadata("agency"),
    );
    expect(reader.provenance).toBe("test_double");
    expect(createDeploymentReader().provenance).toBe("live");
    expect(await reader.read("agency", liveOrigin("agency"))).toEqual({
      sha: SHA,
      revision: "drts-dev-agency-portal-web-00042-abc",
    });
  });

  it("accepts a tagged revision without traffic and the service's second URL", () => {
    const value = serviceMetadata("api");
    value.status.traffic.push({ revisionName: "drts-dev-api-00041-old" });
    value.status.url = "https://drts-dev-api-123.us-central1.run.app";
    value.metadata.annotations["run.googleapis.com/urls"] = JSON.stringify([
      value.status.url,
      liveOrigin("api"),
    ]);
    expect(readServingRevision("api", value).origin).toBe(liveOrigin("api"));
  });

  it.each<
    [string, (value: ReturnType<typeof serviceMetadata>) => void, string]
  >([
    [
      "a rollout in progress",
      (value) => {
        value.status.latestCreatedRevisionName = "drts-dev-api-00043-new";
      },
      "rollout is not stable",
    ],
    [
      "split traffic",
      (value) => {
        value.status.traffic = [
          { ...value.status.traffic[0], percent: 90 },
          { revisionName: "drts-dev-api-00041-old", percent: 10 },
        ];
      },
      "traffic",
    ],
    [
      "traffic on an older revision",
      (value) => {
        value.status.traffic = [
          { revisionName: "drts-dev-api-00041-old", percent: 100 },
        ];
      },
      "traffic",
    ],
    [
      "no traffic entry",
      (value) => {
        value.status.traffic = [];
      },
      "traffic",
    ],
    [
      "no SHA",
      (value) => {
        value.spec.template.spec.containers[0]!.env = [];
      },
      "no full commit SHA",
    ],
    [
      "another address",
      (value) => {
        value.status.url = "https://drts-dev-api-other-uc.a.run.app";
      },
      "expected origin",
    ],
  ])("refuses %s", (_name, change, reason) => {
    const value = serviceMetadata("api");
    change(value);
    expect(() => readServingRevision("api", value)).toThrow(reason);
  });

  it("does not repeat what gcloud said", async () => {
    const reader = createDeploymentReader(async () => {
      throw new Error(`denied for ${MAILBOX}`);
    });
    const error = await reader.readRow("api").catch((reason) => reason);
    expect(error).toBeInstanceOf(LiveJourneyError);
    expect(error.message).toBe("drts-dev-api: metadata unavailable");
  });
});

// ---------------------------------------------------------------------------
// API part
// ---------------------------------------------------------------------------

describe("API part", () => {
  function harness(
    answer: (url: URL, init: RequestInit) => Response = () =>
      Response.json({ data: {} }),
  ) {
    type Sent = { url: URL; init: RequestInit; headers: Headers };
    const sent: Sent[] = [];
    const signIn: Sent[] = [];
    let minted = 0;
    let now = 0;
    const shaHeader = { "x-drts-candidate-sha": SHA };
    /** Tests replace one of these to make the admin sign-in go wrong. */
    const admin = {
      exchange: () =>
        Response.json(
          {
            token: `admin-session-${++minted}`,
            session_id: `session-${minted}`,
          },
          { status: 201, headers: shaHeader },
        ),
      identity: () => ({
        principal_id: "synthetic-admin",
        realm: "platform",
        actor_type: "platform_admin",
        session_id: `session-${minted}`,
      }),
      readback: () =>
        Response.json(
          { data: { active: true, identity: admin.identity() } },
          { headers: shaHeader },
        ),
    };
    const api = createLiveApi({
      expectedSha: SHA,
      apiIdToken: "invoker-token",
      adminIdToken: "admin-invoker-token",
      replace: {
        fetch: (async (input: URL, init: RequestInit) => {
          const row = { url: input, init, headers: new Headers(init.headers) };
          if (input.pathname === "/control-plane-proxy/auth/token") {
            signIn.push(row);
            return admin.exchange();
          }
          if (input.pathname === "/api/auth/session") {
            signIn.push(row);
            return admin.readback();
          }
          sent.push(row);
          return answer(input, init);
        }) as typeof fetch,
        nowMs: () => now,
      },
    });
    return {
      api,
      sent,
      signIn,
      admin,
      minted: () => minted,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }
  const post = (pathname: string, extra = {}) => ({
    method: "POST" as const,
    path: pathname,
    headers: {},
    body: { a: 1 },
    ...extra,
  });

  it("adds both credentials, and only the invoker on a member's own request", async () => {
    const { api, sent } = harness(() =>
      Response.json(
        { data: { step_up_reference: "x" } },
        { status: 201, headers: { "x-drts-candidate-sha": SHA } },
      ),
    );
    expect(api.provenance).toBe("test_double");
    expect(
      await api.send(
        post("/api/tenant/users", { headers: { "x-tenant-id": "t" } }),
      ),
    ).toEqual({
      status: 201,
      candidateSha: SHA,
      body: { data: { step_up_reference: "x" } },
    });
    await api.send(
      post("/api/auth/tenant/password-login", { anonymous: true }),
    );
    await api.send({
      method: "GET",
      path: "/api/tenant/users",
      headers: {},
      body: undefined,
    });
    expect(sent.map(({ url }) => url.origin)).toEqual(
      Array(3).fill(liveOrigin("api")),
    );
    expect(
      sent.map(({ headers }) => headers.get("x-drts-authorization")),
    ).toEqual(["Bearer admin-session-1", null, "Bearer admin-session-1"]);
    for (const { headers, init } of sent) {
      expect(headers.get("x-serverless-authorization")).toBe(
        "Bearer invoker-token",
      );
      expect(headers.has("authorization")).toBe(false);
      expect(init.redirect).toBe("error");
    }
    expect(sent[0]!.headers.get("x-tenant-id")).toBe("t");
    expect(sent.map(({ init }) => init.body)).toEqual([
      '{"a":1}',
      '{"a":1}',
      undefined,
    ]);
  });

  it("signs in at the admin site and reads the session back from the API", async () => {
    const { api, signIn } = harness();
    await api.send(post("/api/tenant/users"));
    await api.send(post("/api/tenant/users"));
    expect(
      signIn.map(({ url, init, headers }) => [
        url.href,
        init.method,
        init.body,
        init.redirect,
        headers.get("x-serverless-authorization"),
        headers.get("x-drts-authorization"),
        headers.has("authorization"),
      ]),
    ).toEqual([
      [
        `${liveOrigin("admin")}/control-plane-proxy/auth/token`,
        "POST",
        "{}",
        "error",
        "Bearer admin-invoker-token",
        null,
        false,
      ],
      [
        `${liveOrigin("api")}/api/auth/session`,
        "GET",
        undefined,
        "error",
        "Bearer invoker-token",
        "Bearer admin-session-1",
        false,
      ],
    ]);
  });

  type Admin = ReturnType<typeof harness>["admin"];
  const otherSha = { "x-drts-candidate-sha": OTHER_SHA };
  it.each<[string, (admin: Admin) => void, number]>([
    [
      "a refused exchange",
      (admin) => {
        admin.exchange = () => new Response("<html>", { status: 403 });
      },
      0,
    ],
    [
      "an exchange without a token",
      (admin) => {
        admin.exchange = () => Response.json({}, { status: 201 });
      },
      0,
    ],
    [
      "an exchange by another version",
      (admin) => {
        admin.exchange = () =>
          Response.json({ token: "t" }, { status: 201, headers: otherSha });
      },
      1,
    ],
    [
      "a refused readback",
      (admin) => {
        admin.readback = () =>
          Response.json(
            {},
            { status: 401, headers: { "x-drts-candidate-sha": SHA } },
          );
      },
      1,
    ],
    [
      "a readback by another version",
      (admin) => {
        admin.readback = () =>
          Response.json(
            { data: { active: true, identity: admin.identity() } },
            { headers: otherSha },
          );
      },
      1,
    ],
    ...(
      [
        ["another realm", { realm: "tenant" }],
        ["another kind of actor", { actor_type: "ops_user" }],
        ["another session", { session_id: "session-x" }],
      ] as const
    ).map(
      ([name, change]) =>
        [
          name,
          (admin: Admin) => {
            const identity = admin.identity;
            admin.identity = () => ({ ...identity(), ...change });
          },
          1,
        ] as [string, (admin: Admin) => void, number],
    ),
  ])(
    "sends nothing after %s and signs out what it opened",
    async (_name, change, opened) => {
      const { api, sent, admin } = harness(() =>
        Response.json({ data: { revoked: true } }),
      );
      change(admin);
      await expect(api.send(post("/api/tenant/users"))).rejects.toThrow();
      expect(sent).toEqual([]);
      expect(await api.close()).toBe(true);
      expect(sent.map(({ url }) => url.pathname)).toEqual(
        Array(opened).fill("/api/auth/logout"),
      );
    },
  );

  it("renews an old admin session only at the start of an action", async () => {
    const { api, sent, minted, advance } = harness();
    const stepUp = "/api/identity/step-up-proofs";
    await api.send(post(stepUp));
    advance(6 * 60_000);
    // This one belongs to the proof above.
    await api.send(post("/api/tenant/users"));
    expect(minted()).toBe(1);
    await api.send(post(stepUp));
    await api.send(post("/api/tenant/users"));
    expect(
      sent.map(({ headers }) => headers.get("x-drts-authorization")!.at(-1)),
    ).toEqual(["1", "1", "2", "2"]);
  });

  it("sends a refused or broken request once", async () => {
    const refused = harness(() => new Response("<html>", { status: 503 }));
    expect(await refused.api.send(post("/api/tenant/users"))).toEqual({
      status: 503,
      body: null,
      candidateSha: null,
    });
    expect(refused.sent).toHaveLength(1);
    const broken = harness(() => {
      throw new Error("socket closed");
    });
    await expect(broken.api.send(post("/api/tenant/users"))).rejects.toThrow();
    expect(broken.sent).toHaveLength(1);
  });

  it("signs out every admin session and says when one stayed open", async () => {
    let revoked = true;
    const { api, sent, advance } = harness(() =>
      Response.json({ data: { revoked, logged_out: true } }),
    );
    const stepUp = post("/api/identity/step-up-proofs");
    await api.send(stepUp);
    advance(6 * 60_000);
    await api.send(stepUp);
    expect(await api.close()).toBe(true);
    expect(
      sent
        .filter(({ url }) => url.pathname === "/api/auth/logout")
        .map(({ headers }) => headers.get("x-drts-authorization")),
    ).toEqual(["Bearer admin-session-1", "Bearer admin-session-2"]);
    expect(await api.close()).toBe(true);
    revoked = false;
    await api.send(stepUp);
    expect(await api.close()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The commands in the workflow's order
// ---------------------------------------------------------------------------

describe("browser part", () => {
  it("opens only the agency portal in English", async () => {
    const cookies: unknown[] = [];
    const browser = {
      newContext: async () => ({
        addCookies: async (added: unknown[]) => cookies.push(...added),
        newPage: async () => ({}),
      }),
      close: async () => undefined,
    } as unknown as Browser;
    const { portals } = await createLiveBrowser(async () => browser);
    for (const portal of ["tenant", "enterprise", "fleet"] as const)
      await portals.open({ portal, origin: liveOrigin(portal) });
    expect(cookies).toEqual([]);
    await portals.open({ portal: "agency", origin: liveOrigin("agency") });
    expect(cookies).toEqual([
      { name: "drts-locale-v2", value: "en", url: liveOrigin("agency") },
    ]);
  });
});

describe("commands", () => {
  const env = {
    GITHUB_ACTIONS: "true",
    DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
    DEV_GCP_REGION: "us-central1",
    EXPECTED_RUNTIME_SHA: SHA,
    PWD_JOURNEY_TENANT_ALIAS: "pwd-tenant",
    PWD_JOURNEY_AGENCY_ALIAS: "pwd-agency",
    PWD_JOURNEY_FLEET_ALIAS: "pwd-fleet",
    PWD_JOURNEY_TENANT_ID: "tenant-dev-001",
    PWD_JOURNEY_AGENCY_ID: "agency-dev-001",
    PWD_JOURNEY_FLEET_PARTNER_ID: "fleet-dev-001",
    PWD_JOURNEY_FLEET_ENTRY_SLUG: "fleet-dev-entry",
    PWD_JOURNEY_API_ID_TOKEN: "synthetic-api-id-token",
    PWD_JOURNEY_ADMIN_ID_TOKEN: "synthetic-admin-id-token",
  };

  /**
   * Stands in for everything outside this process: gcloud, the API, the Python
   * helper and the portals. It answers a correct journey; the refusals the
   * product would give are covered in shared-dev-password-journey.test.ts.
   */
  function offlineSharedDev() {
    const secrets: string[] = [
      MAILBOX,
      ...["pwd-tenant", "pwd-agency", "pwd-fleet"].map(alias),
      env.PWD_JOURNEY_API_ID_TOKEN,
      env.PWD_JOURNEY_ADMIN_ID_TOKEN,
    ];
    const secret = (value: string) => {
      secrets.push(value);
      return value;
    };
    let count = 0;
    const events: string[] = [];
    const deployed = {} as Record<string, unknown>;
    const deploy = (service: LiveService, sha: string, suffix?: string) => {
      const value = serviceMetadata(service, sha, suffix);
      deployed[
        value.status.latestReadyRevisionName.split("-").slice(0, -2).join("-")
      ] = value;
    };
    const services: LiveService[] = [
      "tenant",
      "enterprise",
      "agency",
      "fleet",
      "api",
      "admin",
    ];
    for (const service of services) deploy(service, SHA);

    let pending: Record<string, unknown> | null = null;
    let uid = 100;
    let nowMs = 1_795_000_005_000;
    const world = {
      secrets,
      events,
      deploy,
      loginStatus: (_portal: JourneyPortal, status: number) => status,
      mailArrives: (() => true) as (subject: string) => boolean,
      onReset: (() => undefined) as (portal: JourneyPortal) => void,
    };

    const invite = (portal: JourneyPortal) => {
      const expiresAt = new Date(nowMs + 86_400_000 + ++count).toISOString();
      pending = {
        link: `${liveOrigin(portal)}/invite?token=${secret(`ti_offlineinvitation${++count}`)}`,
        expires_at: expiresAt,
      };
      return { delivery_status: "delivered", expires_at: expiresAt };
    };
    const answer = (data: unknown, status = 201) =>
      Response.json(
        { data },
        { status, headers: { "x-drts-candidate-sha": SHA } },
      );
    const apiFetch = (async (input: URL) => {
      const { pathname } = input;
      if (pathname === "/control-plane-proxy/auth/token")
        return Response.json(
          { token: secret("synthetic-admin-session"), session_id: "session-1" },
          { status: 201, headers: { "x-drts-candidate-sha": SHA } },
        );
      if (pathname === "/api/auth/session")
        return answer(
          {
            active: true,
            identity: {
              principal_id: "synthetic-admin",
              realm: "platform",
              actor_type: "platform_admin",
              session_id: "session-1",
            },
          },
          200,
        );
      events.push(`api:${pathname}`);
      if (pathname.endsWith("/step-up-proofs"))
        return answer({
          step_up_reference: secret(`stepup_offline${++count}`),
        });
      if (pathname.endsWith("/password-login"))
        return answer({
          access_token: secret("eyJofflineoffline.eyJofflineoffline.sig"),
        });
      if (pathname.endsWith("/logout"))
        return answer({ revoked: true, logged_out: true });
      if (pathname.endsWith("/role")) return answer({ status: "suspended" });
      if (pathname.endsWith("/deactivate"))
        return answer({ status: "disabled" });
      if (pathname === "/api/tenant/users")
        return answer({
          user_id: "tenant_user_1",
          invitation: invite("tenant"),
        });
      return answer({
        member: { membership_id: "membership_1" },
        invitation: invite(
          pathname.includes("/agencies/") ? "agency" : "fleet",
        ),
      });
    }) as typeof fetch;

    function openPortal(portal: JourneyPortal): PortalSession {
      const log = (event: string) => events.push(`${portal}:${event}`);
      let withCode = false;
      let totpEnrolled = false;
      let replaced = "";
      let current = "";
      return {
        async pageLanguage() {
          return {
            path: "/",
            lang: "en",
            title: "DRTS Regulatory Agency Read-Only Portal",
          };
        },
        async acceptInvitation({ password, onFormReady }) {
          await onFormReady?.({ status: 200, submitText: "Save password" });
          log("accept");
          current = secret(password);
          return { acceptStatus: 201, loginStatus: 200 };
        },
        async openLoginFromGate() {
          return 200;
        },
        async login({ password, totpCode }) {
          log("login");
          current ||= password;
          const refused = password === replaced || (totpEnrolled && !totpCode);
          withCode = Boolean(totpCode);
          return world.loginStatus(portal, refused ? 401 : 200);
        },
        async beginTotpEnrollment() {
          log("totp-enroll");
          const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
          const value = Array.from(
            { length: 32 },
            (_, index) => letters[(index * 7 + ++count) % 32],
          ).join("");
          return {
            status: 201,
            secret: secret(value),
            otpauthUri: secret(`otpauth://totp/x?secret=${value}`),
          };
        },
        async confirmTotpEnrollment() {
          log("totp-confirm");
          totpEnrolled = true;
          const batch = "ABCDEFGHJKLMNPQRSTUVWXYZ"[++count % 24]!;
          const tail = "23456789AB";
          return {
            status: 201,
            recoveryCodes: Array.from({ length: 10 }, (_, index) =>
              secret(`ABCD-${batch}F2${tail[index]}-KLMN-PQRS`),
            ),
          };
        },
        async currentAuthMethods() {
          return withCode ? ["pwd", "otp"] : ["pwd"];
        },
        async signOutAllDevices() {
          log("logout");
          return {
            authMethods: await this.currentAuthMethods(),
            logoutStatus: 200,
            replayedSessionStatus: 401,
          };
        },
        async requestPasswordReset() {
          log("reset-request");
          world.onReset(portal);
          const owner = portal === "enterprise" ? "tenant" : portal;
          pending = {
            link: `${liveOrigin(owner)}/reset-password?token=${secret(`prt_offlinereset${++count}`)}`,
          };
          return 202;
        },
        async confirmPasswordReset(_url, newPassword) {
          log("reset-confirm");
          replaced = current;
          current = secret(newPassword);
          return 200;
        },
        async saveRedactedScreenshot() {},
        async close() {
          log("close");
        },
      };
    }

    const replace: LiveReplacements = {
      describe: async (serviceName) => deployed[serviceName],
      fetch: (async (input: string) => {
        events.push(`probe:${new URL(input).hostname.split("-r6")[0]}`);
        return new Response("", {
          headers: { "x-drts-candidate-sha": SHA },
        });
      }) as unknown as typeof fetch,
      api: {
        fetch: apiFetch,
        nowMs: () => nowMs,
      },
      askMailbox: async (request) => {
        events.push(`mailbox:${String(request.mode)}`);
        if (request.mode === "resolve")
          return {
            mailbox: MAILBOX,
            recipients: {
              tenant: alias("pwd-tenant"),
              agency: alias("pwd-agency"),
              fleet: alias("pwd-fleet"),
            },
          };
        if (request.mode === "baseline") return { baseline_uid: uid };
        if (!world.mailArrives(String(request.subject)))
          throw Object.assign(new Error("x"), {
            stage: "message_not_found_before_deadline",
          });
        return {
          uid: ++uid,
          recipients: [request.recipient],
          subject: request.subject,
          ...pending,
        };
      },
      portals: {
        provenance: "test_double",
        async open({ portal }) {
          events.push(`${portal}:open`);
          return openPortal(portal);
        },
      },
      clock: {
        provenance: "test_double",
        nowMs: () => nowMs,
        waitFn: async (ms) => {
          nowMs += ms;
        },
      },
    };
    const evidenceDir = path.join(temporaryDirectory(), "evidence");
    const printed: string[] = [];
    const run = (command: string, change: Record<string, string> = {}) =>
      runLiveCommand(
        command,
        { ...env, ...change },
        { evidenceDir, replace, print: (line) => printed.push(line) },
      );
    const read = (name: string) =>
      readFileSync(path.join(evidenceDir, name), "utf8");
    return { world, replace, evidenceDir, printed, run, read };
  }

  const opened = (events: string[]) =>
    events.filter((event) => event.endsWith(":open"));

  it("walks the four portals in order and leaves no secret in files or output", async () => {
    const { world, printed, run, read } = offlineSharedDev();
    expect(await run("before")).toBe(0);
    expect(await run("preflight")).toBe(0);
    expect(world.events).toEqual([
      "probe:drts-dev-tenant-console-web",
      "probe:drts-dev-enterprise-dispatch-web",
      "probe:drts-dev-agency-portal-web",
      "probe:drts-dev-fleet-partner-portal-web",
      "mailbox:resolve",
    ]);
    expect(await run("run")).toBe(0);
    expect(await run("after")).toBe(0);
    expect(await run("scan")).toBe(0);

    expect(opened(world.events)).toEqual([
      "tenant:open",
      "enterprise:open",
      "agency:open",
      "fleet:open",
    ]);
    // The admin session ends after the last account is disabled.
    expect(
      world.events.filter((event) => event.startsWith("api:")).at(-1),
    ).toBe("api:/api/auth/logout");

    const receipt = JSON.parse(read("receipt.json")) as JourneyReceipt;
    expect(receipt).toMatchObject({
      phase: "completed",
      outcome: "passed",
      evidenceClass: "offline_test",
      formalAcceptance: "not_decided_here",
      runtimeUnchanged: true,
      totpSource: {
        kind: "programmatic",
        label: SIMULATED_AUTHENTICATOR_DEVICE_LABEL,
        physicalAuthenticator: false,
      },
    });
    expect(receipt.portals.map((row) => row.steps.length)).toEqual([
      11, 10, 12, 11,
    ]);
    expect(world.events).toContain("enterprise:totp-enroll");
    expect(world.events).toContain("enterprise:totp-confirm");
    expect(
      world.events.filter(
        (event) => event === "api:/api/auth/tenant/password-login",
      ),
    ).toHaveLength(2);
    expect(receipt.cleanup.every((row) => row.reusable)).toBe(true);
    expect(JSON.parse(read("runtime-after.json"))).toEqual(
      JSON.parse(read("runtime-before.json")),
    );
    expect(printed).toContain(
      `Evidence class: offline_test; TOTP: ${SIMULATED_AUTHENTICATOR_DEVICE_LABEL}.`,
    );

    const visible = [
      ...printed,
      read("receipt.json"),
      read("runtime-before.json"),
      read("runtime-after.json"),
    ].join("\n");
    expect(world.secrets.length).toBeGreaterThan(50);
    for (const value of world.secrets) expect(visible).not.toContain(value);
    expect(findEvidenceLeaks(visible)).toEqual([]);
  });

  it("starts nothing when one service runs another version", async () => {
    const { world, printed, run, evidenceDir } = offlineSharedDev();
    world.deploy("agency", OTHER_SHA);
    expect(await run("before")).toBe(1);
    expect(printed).toEqual([
      "Not the expected SHA: drts-dev-agency-portal-web.",
    ]);
    expect(existsSync(path.join(evidenceDir, "runtime-before.json"))).toBe(
      false,
    );
    expect(await run("run")).toBe(1);
    expect(world.events).toEqual([]);
  });

  it("fails the run and the comparison when a version changes in between", async () => {
    const { world, printed, run, read } = offlineSharedDev();
    await run("before");
    world.onReset = (portal) => {
      if (portal === "enterprise") world.deploy("agency", SHA, "00043-new");
    };
    expect(await run("run")).toBe(1);
    expect(opened(world.events)).toEqual(["tenant:open", "enterprise:open"]);
    const receipt = JSON.parse(read("receipt.json")) as JourneyReceipt;
    expect(receipt.portals[2]!.failure?.code).toBe("deployment_mismatch");
    expect(await run("after")).toBe(1);
    expect(printed.at(-1)).toBe(
      "Changed during the run: drts-dev-agency-portal-web.",
    );
  });

  it("notices a change of the admin site, which no portal step reads", async () => {
    const { world, printed, run } = offlineSharedDev();
    await run("before");
    expect(await run("run")).toBe(0);
    world.deploy("admin", SHA, "00043-new");
    expect(await run("after")).toBe(1);
    expect(printed.at(-1)).toBe(
      "Changed during the run: drts-dev-platform-admin-web.",
    );
  });

  it("stops a portal at its first failed login and never repeats it", async () => {
    const { world, printed, run } = offlineSharedDev();
    await run("before");
    world.loginStatus = (portal, status) =>
      portal === "agency" && status === 200 ? 423 : status;
    expect(await run("run")).toBe(1);
    expect(printed).toContain(
      "agency-portal-web: failed, 7 steps after 3d2: login_failed (HTTP 423)",
    );
    expect(
      world.events.filter((event) => event === "agency:login"),
    ).toHaveLength(2);
    expect(world.events).not.toContain("api:/api/auth/agency/password-login");
    expect(printed).toContain(
      "agency account: member disabled, TOTP not_attempted; next run needs a new alias",
    );
  });

  it("stops enterprise and reports still_enrolled when tenant TOTP removal fails", async () => {
    const { replace, printed, run } = offlineSharedDev();
    const original = replace.api!.fetch;
    replace.api!.fetch = (async (input: URL, init: RequestInit) =>
      input.pathname === "/api/auth/tenant/password-login"
        ? Response.json(
            { error: { code: "REFUSED" } },
            { status: 409, headers: { "x-drts-candidate-sha": SHA } },
          )
        : original(input, init)) as typeof fetch;
    await run("before");
    expect(await run("run")).toBe(1);
    expect(printed).toContain(
      "enterprise-dispatch-web: failed, 0 steps after no step: totp_removal_failed (HTTP 409)",
    );
    expect(printed).toContain(
      "tenant account: member disabled, TOTP still_enrolled; next run needs a new alias",
    );
  });

  it("reports mail that does not arrive", async () => {
    const { world, printed, run } = offlineSharedDev();
    await run("before");
    world.mailArrives = (subject) => subject !== TENANT_SUBJECT;
    expect(await run("run")).toBe(1);
    expect(printed).toContain(
      "tenant-console-web: failed, 0 steps after no step: mail_timeout",
    );
    expect(printed).toContain(
      "enterprise-dispatch-web: not_run, 0 steps: shared_tenant_account_not_ready",
    );
  });

  it("fails when an admin session stays open", async () => {
    const { replace, printed, run } = offlineSharedDev();
    const original = replace.api!.fetch;
    replace.api!.fetch = (async (input: URL, init: RequestInit) =>
      input.pathname === "/api/auth/logout"
        ? new Response("", { status: 500 })
        : original(input, init)) as typeof fetch;
    await run("before");
    expect(await run("run")).toBe(1);
    expect(printed.at(-1)).toBe("Admin sessions closed: no.");
  });

  it("names the aliases to add when the allowlist lacks them", async () => {
    const { world, replace, printed, run } = offlineSharedDev();
    await run("before");
    const gcloud = fakeGcloud({ allowlist: alias("pwd-agency") });
    replace.askMailbox = (request, timeoutMs) =>
      askMailboxHelper(request, timeoutMs, [
        "env",
        `PATH=${gcloud}:${process.env.PATH}`,
        "GITHUB_ACTIONS=true",
        "DEV_GCP_PROJECT_ID=drts-dev-devcc-20260825",
        "python3",
        "-B",
        helperPath,
      ]);
    for (const command of ["preflight", "run"])
      expect(await run(command)).toBe(1);
    expect(printed.slice(1)).toEqual(
      Array(2).fill(
        "Add these mailbox aliases to drts-dev-smtp-recipient-allowlist as full addresses, then deploy: pwd-fleet, pwd-tenant.",
      ),
    );
    expect(opened(world.events)).toEqual([]);
  });

  it("withholds unexpected errors and refuses to run elsewhere", async () => {
    const { replace, printed, run } = offlineSharedDev();
    await run("before");
    replace.askMailbox = async () => {
      throw new Error(`imap ${MAILBOX}`);
    };
    expect(await run("run")).toBe(1);
    expect(printed.at(-1)).toBe("The command failed; details are withheld.");
    expect(await run("before", { GITHUB_ACTIONS: "" })).toBe(1);
    expect(await run("before", { DEV_GCP_PROJECT_ID: "other" })).toBe(1);
    expect(await run("before", { EXPECTED_RUNTIME_SHA: "abc" })).toBe(1);
    expect(await run("unknown")).toBe(1);
    expect(printed.join("\n")).not.toContain("@");
  });
});

describe("leak scan", () => {
  it.each([
    ["address", MAILBOX],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9"],
    ["one_time_link", "/invite?token=abc"],
    ["opaque_token", "ti_abcdefghijklmnop"],
    ["opaque_token", "stepup_0123456789abcdef"],
    ["otpauth_uri", "otpauth://totp/x"],
    ["recovery_code", "ABCD-EFGH-JKLM-NPQR"],
    ["totp_secret", "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"],
    ["bearer", "Bearer abc"],
  ])("finds a value of kind %s", (kind, value) => {
    expect(findEvidenceLeaks(`{"x":"${value}"}`)).toContain(kind);
  });

  it("fails the scan command without printing the value", async () => {
    const evidenceDir = temporaryDirectory();
    writeFileSync(path.join(evidenceDir, "receipt.json"), `"${MAILBOX}"`);
    const printed: string[] = [];
    expect(
      await runLiveCommand(
        "scan",
        {},
        { evidenceDir, print: (line) => printed.push(line) },
      ),
    ).toBe(1);
    expect(printed).toEqual([
      "runtime-before.json: not written",
      "runtime-after.json: not written",
      "receipt.json: contains address",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

describe("workflow", () => {
  type Step = {
    name?: string;
    id?: string;
    if?: string;
    run?: string;
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
  };
  let text = "";
  let workflow: {
    on: Record<string, { inputs: Record<string, { default?: unknown }> }>;
    permissions: Record<string, string>;
    concurrency: Record<string, unknown>;
    jobs: Record<
      string,
      {
        permissions: Record<string, string>;
        env: Record<string, string>;
        "timeout-minutes": number;
        steps: Step[];
      }
    >;
  };
  let steps: Step[] = [];
  beforeAll(() => {
    const require = createRequire(import.meta.url);
    const { load } = createRequire(require.resolve("eslint/package.json"))(
      "js-yaml",
    ) as { load: (source: string) => unknown };
    text = readFileSync(
      path.join(root, ".github/workflows/shared-dev-password-journey.yml"),
      "utf8",
    );
    workflow = load(text) as typeof workflow;
    steps = workflow.jobs.journey!.steps;
  });
  const indexOf = (part: string) => {
    const index = steps.findIndex((step) =>
      `${step.name ?? ""} ${step.uses ?? ""} ${step.run ?? ""}`.includes(part),
    );
    expect(index, part).toBeGreaterThanOrEqual(0);
    return index;
  };
  const command = (name: string) =>
    indexOf(`shared-dev-password-journey-live.ts ${name}`);

  it("starts by hand only, one run at a time, and defaults to the check", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflow.on.workflow_dispatch!.inputs.check_only!.default).toBe(
      true,
    );
    expect(workflow.concurrency).toEqual({
      group: "shared-dev-password-journey",
      "cancel-in-progress": false,
    });
    expect(Object.keys(workflow.jobs)).toEqual(["journey"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.journey!.permissions).toEqual({
      contents: "read",
      actions: "read",
      "id-token": "write",
    });
    expect(text).not.toContain("continue-on-error");
  });

  it("refuses an overlapping deployment before sign-in and again before the journey", () => {
    // A pattern, not a path: this checks the workflow's text and never opens
    // the guard, and tools/ci/test_classify_change_scope.py counts each path
    // written here as a file the bureau E2E job reads.
    const guard =
      /^python3 tests\/e2e\/system-remediation\/sr-live-mail-001\/deployment-guard\.py$/;
    const guards = steps.flatMap((step, index) =>
      guard.test(step.run ?? "") ? [index] : [],
    );
    expect(guards).toHaveLength(2);
    expect(guards[0]).toBeLessThan(indexOf("google-github-actions/auth@v2"));
    expect(guards[1]).toBe(command("run") - 1);
    for (const index of guards)
      expect(steps[index]!.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
  });

  it("reads the versions on both sides and uploads only scanned evidence", () => {
    const order = [
      indexOf("Mask the mailbox"),
      command("before"),
      command("preflight"),
      command("run"),
      command("after"),
      command("scan"),
      indexOf("actions/upload-artifact@v4"),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(steps[command("after")]!.if).toContain("always()");
    expect(steps[command("scan")]!.if).toContain("always()");
    const upload = steps[indexOf("actions/upload-artifact@v4")]!;
    expect(upload.if).toBe("always() && steps.leak_scan.outcome == 'success'");
    expect(String(upload.with!.path).trim().split("\n")).toEqual([
      ".artifacts/shared-dev-password-journey/runtime-before.json",
      ".artifacts/shared-dev-password-journey/runtime-after.json",
      ".artifacts/shared-dev-password-journey/receipt.json",
      ".artifacts/shared-dev-password-journey/screenshots/*.png",
    ]);
  });

  it("creates nothing in check-only mode", () => {
    for (const part of [
      "Mint the API audience proof",
      "Mint the private Admin audience proof",
      "shared-dev-password-journey-live.ts run",
    ])
      expect(steps[indexOf(part)]!.if).toBe("${{ !inputs.check_only }}");
    expect(steps[command("preflight")]!.if).toBeUndefined();
  });

  it("keeps expressions out of scripts and tokens out of other steps", () => {
    for (const step of steps) expect(step.run ?? "").not.toContain("${{");
    const withToken = steps.filter((step) =>
      JSON.stringify(step.env ?? {}).includes("id_token"),
    );
    expect(withToken).toEqual([steps[command("run")]]);
    expect(JSON.stringify(workflow.jobs.journey!.env)).not.toContain(
      "secrets.",
    );
  });

  const goodEnv = {
    GITHUB_SHA: SHA,
    EXPECTED_DEFINITION_SHA: SHA,
    EXPECTED_RUNTIME_SHA: OTHER_SHA,
    DEV_GCP_PROJECT_ID: "drts-dev-devcc-20260825",
    DEV_GCP_REGION: "us-central1",
    PWD_JOURNEY_TENANT_ALIAS: "pwd-tenant",
    PWD_JOURNEY_AGENCY_ALIAS: "pwd-agency-2",
    PWD_JOURNEY_FLEET_ALIAS: "pwd-fleet",
    PWD_JOURNEY_AGENCY_ID: "agency_1",
    PWD_JOURNEY_FLEET_ENTRY_SLUG: "fleet-demo-001",
  };
  const runStep = (step: Step, stepEnv: Record<string, string>, bin = "") =>
    spawnSync("bash", ["-c", step.run!], {
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: `${bin}:${process.env.PATH}`, ...stepEnv },
    });

  it("accepts valid inputs in its first step", () => {
    expect(steps[0]!.name).toBe("Validate inputs and the shared dev target");
    expect(runStep(steps[0]!, goodEnv).status).toBe(0);
  });
  it.each([
    ["EXPECTED_RUNTIME_SHA", "bbbbbbb"],
    ["EXPECTED_DEFINITION_SHA", OTHER_SHA],
    ["DEV_GCP_PROJECT_ID", "nodal-alloy-503700-s3"],
    ["DEV_GCP_REGION", "asia-east1"],
    ["PWD_JOURNEY_TENANT_ALIAS", "invite"],
    ["PWD_JOURNEY_AGENCY_ALIAS", "pwd-a@x.test"],
    ["PWD_JOURNEY_FLEET_ALIAS", ""],
    ["PWD_JOURNEY_AGENCY_ID", "a/../b"],
    ["PWD_JOURNEY_FLEET_ENTRY_SLUG", "x?y"],
  ])("refuses %s=%s in its first step", (name, value) => {
    expect(runStep(steps[0]!, { ...goodEnv, [name]: value }).status).not.toBe(
      0,
    );
  });

  it("prints mailbox values only as masks", () => {
    const run = runStep(
      steps[indexOf("Mask the mailbox")]!,
      goodEnv,
      fakeGcloud(),
    );
    expect(run.status).toBe(0);
    const lines = run.stdout.trim().split("\n");
    expect(lines.every((line) => line.startsWith("::add-mask::"))).toBe(true);
    expect(lines.map((line) => line.slice("::add-mask::".length))).toEqual([
      MAILBOX,
      alias("pwd-tenant"),
      alias("pwd-agency-2"),
      alias("pwd-fleet"),
      "synthetic-mailbox-password",
      "sender@mail.drts.test",
    ]);
  });
});
