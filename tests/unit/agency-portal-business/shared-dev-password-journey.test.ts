import { generate } from "otplib";
import { describe, expect, it } from "vitest";

import {
  JourneyInputError,
  REQUIRED_JOURNEY_FIELDS,
  SHARED_DEV_SERVICES,
  isAuthorizedRecipient,
  loadSharedDevJourneyConfig,
  runSharedDevPasswordJourney,
  type JourneyMail,
  type JourneyPortal,
  type JourneyReceipt,
  type JourneyService,
  type PortalSession,
  type SharedDevJourneyOptions,
} from "../../e2e/agency-portal-business/shared-dev-password-journey";
import { SIMULATED_AUTHENTICATOR_DEVICE_LABEL } from "../../e2e/agency-portal-business/totp-authenticator-fixture";

const MAILBOX = "journey.box@mail.drts.test";
const SERVICES = Object.keys(SHARED_DEV_SERVICES) as JourneyService[];
const shaOf = (service: JourneyService) =>
  String(SERVICES.indexOf(service) + 1).repeat(40);
const revisionOf = (service: JourneyService) =>
  `${SHARED_DEV_SERVICES[service].serviceName}-00042-abc`;
const originOf = (service: JourneyService) =>
  `https://${SHARED_DEV_SERVICES[service].host}`;

function validInput(): Record<string, string | undefined> {
  const input: Record<string, string> = {
    PWD_JOURNEY_MAILBOX: MAILBOX,
    PWD_JOURNEY_TENANT_RECIPIENT: "journey.box+tenant@mail.drts.test",
    PWD_JOURNEY_AGENCY_RECIPIENT: "journey.box+agency@mail.drts.test",
    PWD_JOURNEY_FLEET_RECIPIENT: "journey.box+fleet@mail.drts.test",
    PWD_JOURNEY_TENANT_ID: "tenant-dev-001",
    PWD_JOURNEY_AGENCY_ID: "agency-dev-001",
    PWD_JOURNEY_FLEET_PARTNER_ID: "fleet-dev-001",
    PWD_JOURNEY_FLEET_ENTRY_SLUG: "fleet-dev-entry",
  };
  for (const service of SERVICES) {
    const prefix = `PWD_JOURNEY_${service.toUpperCase()}`;
    input[`${prefix}_ORIGIN`] = originOf(service);
    input[`${prefix}_SHA`] = shaOf(service);
    input[`${prefix}_REVISION`] = revisionOf(service);
  }
  return input;
}

interface Account {
  owner: JourneyPortal;
  password: string;
  totpSecret: string;
  lastStep: number;
}

type LoginResult = { status: number; otp: boolean };

/**
 * Stand-in for the shared-dev API, mailbox and portals. It keeps passwords,
 * TOTP replay state and sessions, so a runner that skips or reorders a step
 * gets the refusal the product would give.
 */
function createOfflineWorld() {
  let nowMs = 1_795_000_005_000;
  let uid = 100;
  let tokens = 0;
  const calls: string[] = [];
  const secrets: string[] = [];
  const mailSentinels: string[] = [];
  const logins: { portal: JourneyPortal; status: number }[] = [];
  const mails: (JourneyMail & { subject: string })[] = [];
  const accounts = new Map<string, Account>();
  const resetTokens = new Map<string, string>();
  const secretLetters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let browserCalls = 0;
  let mailboxCalls = 0;
  let apiCalls = 0;
  let deploymentCalls = 0;

  const secret = (value: string) => {
    secrets.push(value);
    return value;
  };
  const sentinel = () => {
    const value = `MAIL-BODY-SENTINEL-${++tokens}`;
    mailSentinels.push(value);
    return value;
  };
  const token = (prefix: string) =>
    secret(`${prefix}_${String(++tokens).padStart(4, "0")}offlinetokenvalue`);
  const deliver = (recipient: string, subject: string, body: string) =>
    mails.push({ uid: ++uid, recipients: [recipient], subject, body });

  async function verifyCode(account: Account, code: string | undefined) {
    if (!code) return false;
    const step = Math.floor(nowMs / 30_000);
    for (const candidate of [step - 1, step, step + 1]) {
      if (candidate <= account.lastStep) continue;
      const expected = await generate({
        secret: account.totpSecret,
        epoch: candidate * 30,
      });
      if (expected === code) {
        account.lastStep = candidate;
        return true;
      }
    }
    return false;
  }

  /** Tests replace single members to inject a fault. */
  const world = {
    calls,
    secrets,
    mailSentinels,
    logins,
    mails,
    deliver,
    get browserCalls() {
      return browserCalls;
    },
    get mailboxCalls() {
      return mailboxCalls;
    },
    get apiCalls() {
      return apiCalls;
    },
    get deploymentCalls() {
      return deploymentCalls;
    },
    deployed: Object.fromEntries(
      SERVICES.map((service) => [
        service,
        { sha: shaOf(service), revision: revisionOf(service) },
      ]),
    ) as Record<JourneyService, { sha: string; revision: string }>,
    apiSha: shaOf("api"),
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    async login(
      _portal: JourneyPortal,
      email: string,
      password: string,
      code?: string,
    ): Promise<LoginResult> {
      const account = accounts.get(email);
      if (!account || account.password !== password)
        return { status: 401, otp: false };
      if (!account.totpSecret) return { status: 200, otp: false };
      return (await verifyCode(account, code))
        ? { status: 200, otp: true }
        : { status: 401, otp: false };
    },
    sendInvitationMail(email: string, subject: string, body: string) {
      deliver(email, subject, body);
    },
    sendResetMail(email: string, body: string) {
      deliver(email, "Reset your DRTS password", body);
    },
    async waitForMail(request: {
      recipient: string;
      subject: string;
      afterUid: number;
    }): Promise<JourneyMail | null> {
      return (
        mails.find(
          (mail) =>
            mail.uid > request.afterUid &&
            mail.subject === request.subject &&
            mail.recipients.includes(request.recipient),
        ) ?? null
      );
    },
  };

  const invitationRoutes: Record<string, [JourneyPortal, string]> = {
    "/api/tenant/users": [
      "tenant",
      "You're invited to join your DRTS tenant workspace",
    ],
    "/api/platform-admin/agencies/agency-dev-001/invitations": [
      "agency",
      "DRTS regulatory portal invitation",
    ],
    "/api/admin/fleet-partners/fleet-dev-001/invitations": [
      "fleet",
      "DRTS Fleet partner portal invitation",
    ],
  };

  function openSession(portal: JourneyPortal): PortalSession {
    const log = (action: string) => calls.push(`${portal}:${action}`);
    let current: { email: string; otp: boolean } | null = null;
    async function submitLogin(email: string, password: string, code?: string) {
      const result = await world.login(portal, email, password, code);
      logins.push({ portal, status: result.status });
      if (result.status === 200) current = { email, otp: result.otp };
      return result.status;
    }
    return {
      async acceptInvitation({ url, email, password }) {
        log("accept");
        const link = new URL(url);
        expect(link.origin).toBe(originOf(portal));
        secret(password);
        accounts.set(email, {
          owner: portal,
          password,
          totpSecret: "",
          lastStep: 0,
        });
        return {
          acceptStatus: 201,
          loginStatus: await submitLogin(email, password),
        };
      },
      async openLoginFromGate() {
        log("gate");
        return 200;
      },
      async login({ email, password, totpCode }) {
        log(totpCode ? "login+totp" : "login");
        return submitLogin(email, password, totpCode);
      },
      async beginTotpEnrollment() {
        log("totp-enroll");
        const value = secret(
          Array.from(
            { length: 32 },
            (_, index) => secretLetters[(index * 7 + ++tokens) % 32],
          ).join(""),
        );
        accounts.get(current!.email)!.totpSecret = value;
        return {
          status: 201,
          secret: value,
          otpauthUri: secret(`otpauth://totp/DRTS:x?secret=${value}`),
        };
      },
      async confirmTotpEnrollment(code) {
        log("totp-confirm");
        const account = accounts.get(current!.email)!;
        if (!(await verifyCode(account, code)))
          return { status: 400, recoveryCodes: [] };
        return {
          status: 201,
          recoveryCodes: Array.from({ length: 10 }, (_, index) =>
            secret(`ABCD-EF2${index + 2 > 9 ? "Z" : index + 2}`),
          ),
        };
      },
      async currentAuthMethods() {
        return current ? ["pwd", ...(current.otp ? ["otp"] : [])] : [];
      },
      async signOutAllDevices() {
        log("logout");
        const authMethods = await this.currentAuthMethods();
        current = null;
        return { authMethods, logoutStatus: 200, replayedSessionStatus: 401 };
      },
      async requestPasswordReset(email) {
        log("reset-request");
        const value = token("prt");
        resetTokens.set(value, email);
        // Enterprise members are tenant members: same mail, same page.
        const origin = originOf(accounts.get(email)!.owner);
        world.sendResetMail(
          email,
          `Hello,\n\n${sentinel()}\nReset your password: ${origin}/reset-password?token=${value}\n`,
        );
        return 202;
      },
      async confirmPasswordReset(url, newPassword) {
        log("reset-confirm");
        const email = resetTokens.get(
          new URL(url).searchParams.get("token") ?? "",
        );
        if (!email) return 400;
        accounts.get(email)!.password = secret(newPassword);
        return 200;
      },
      async saveRedactedScreenshot() {},
      async close() {
        log("close");
      },
    };
  }

  const saved: string[] = [];
  const options: SharedDevJourneyOptions = {
    input: validInput(),
    api: {
      provenance: "test_double",
      async send({ path, body, headers }) {
        apiCalls += 1;
        calls.push(`api:${path}`);
        if (path === "/api/identity/step-up-proofs")
          return {
            status: 201,
            candidateSha: world.apiSha,
            body: { data: { step_up_reference: token("stepup") } },
          };
        const [owner, subject] = invitationRoutes[path]!;
        const { email } = body as { email: string };
        expect(headers["x-drts-step-up-reference"]).toMatch(/^stepup_/);
        const expiresAt = new Date(nowMs + 3_600_000 + ++tokens).toISOString();
        world.sendInvitationMail(
          email,
          subject,
          [
            "Hello,",
            sentinel(),
            "",
            `Accept your invitation: ${originOf(owner)}/invite?token=${token("ti")}`,
            `This invitation expires at ${expiresAt}.`,
          ].join("\r\n"),
        );
        return {
          status: 201,
          candidateSha: world.apiSha,
          body: {
            data: {
              invitation: {
                delivery_status: "delivered",
                expires_at: expiresAt,
              },
            },
          },
        };
      },
    },
    deployment: {
      provenance: "test_double",
      async read(service) {
        deploymentCalls += 1;
        return world.deployed[service];
      },
    },
    mailbox: {
      provenance: "test_double",
      async baselineUid() {
        mailboxCalls += 1;
        return uid;
      },
      waitForMail: (request) => {
        mailboxCalls += 1;
        return world.waitForMail(request);
      },
    },
    browser: {
      provenance: "test_double",
      async open({ portal }) {
        browserCalls += 1;
        calls.push(`${portal}:open`);
        return openSession(portal);
      },
    },
    clock: {
      provenance: "test_double",
      nowMs: () => nowMs,
      waitFn: async (ms) => {
        nowMs += ms;
      },
    },
    totp: {
      kind: "programmatic",
    },
    saveReceipt: async (serialized) => {
      saved.push(serialized);
    },
  };
  return { world, options, saved };
}

const rowOf = (receipt: JourneyReceipt, portal: JourneyPortal) =>
  receipt.portals[["tenant", "enterprise", "agency", "fleet"].indexOf(portal)]!;

async function inputErrorOf(options: SharedDevJourneyOptions) {
  const error = await runSharedDevPasswordJourney(options).then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(JourneyInputError);
  return error as JourneyInputError;
}

describe("PWD-LOGIN-012-DEV: checks before the browser opens", () => {
  it("names every missing field and touches nothing", async () => {
    const { world, options, saved } = createOfflineWorld();
    const error = await inputErrorOf({ ...options, input: {} });
    expect(error.missingFields).toEqual(REQUIRED_JOURNEY_FIELDS);
    expect(REQUIRED_JOURNEY_FIELDS).toHaveLength(23);
    for (const name of REQUIRED_JOURNEY_FIELDS)
      expect(error.message).toContain(name);
    expect(world.calls).toEqual([]);
    expect(world.browserCalls).toBe(0);
    expect(world.mailboxCalls).toBe(0);
    expect(world.apiCalls).toBe(0);
    expect(world.deploymentCalls).toBe(0);
    expect(saved).toEqual([]);
  });

  it.each([...REQUIRED_JOURNEY_FIELDS])(
    "stops when only %s is blank",
    async (name) => {
      const { world, options } = createOfflineWorld();
      const error = await inputErrorOf({
        ...options,
        input: { ...validInput(), [name]: "  " },
      });
      expect(error.missingFields).toEqual([name]);
      expect(world.calls).toEqual([]);
      expect(world.browserCalls).toBe(0);
      expect(world.mailboxCalls).toBe(0);
      expect(world.apiCalls).toBe(0);
      expect(world.deploymentCalls).toBe(0);
    },
  );

  it.each([
    ["http://localhost:3213", "https_required"],
    ["https://localhost:3213", "host_not_in_shared_dev_allowlist"],
    ["https://127.0.0.1", "host_not_in_shared_dev_allowlist"],
    ["https://[::1]:3213", "host_not_in_shared_dev_allowlist"],
    ["https://tenant.smarttransport.tw", "host_not_in_shared_dev_allowlist"],
    [
      "https://tenant-console-web-psabxyprpq-uc.a.run.app",
      "host_not_in_shared_dev_allowlist",
    ],
    [
      "https://drts-dev-tenant-console-web-aaaaaaaaaa-uc.a.run.app",
      "host_not_in_shared_dev_allowlist",
    ],
    [
      "https://evil-drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app",
      "host_not_in_shared_dev_allowlist",
    ],
    [
      "https://sub.drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app",
      "host_not_in_shared_dev_allowlist",
    ],
    [originOf("agency"), "host_not_in_shared_dev_allowlist"],
    [`${originOf("tenant")}.evil.example`, "host_not_in_shared_dev_allowlist"],
    [originOf("tenant").replace("https", "http"), "https_required"],
    [`${originOf("tenant")}:8443`, "bare_origin_required"],
    [`${originOf("tenant")}/login`, "bare_origin_required"],
    [
      originOf("tenant").replace("https://", "https://user:pw@"),
      "credentials_not_allowed",
    ],
    ["tenant", "not_a_url"],
  ])("rejects tenant origin %s", async (origin, reason) => {
    const { world, options } = createOfflineWorld();
    const error = await inputErrorOf({
      ...options,
      input: { ...validInput(), PWD_JOURNEY_TENANT_ORIGIN: origin },
    });
    expect(error.rejectedFields).toEqual([
      { field: "PWD_JOURNEY_TENANT_ORIGIN", reason },
    ]);
    expect(world.calls).toEqual([]);
    expect(world.browserCalls).toBe(0);
    expect(world.mailboxCalls).toBe(0);
    expect(world.apiCalls).toBe(0);
    expect(world.deploymentCalls).toBe(0);
  });

  it("rejects production hosts for every service and a short SHA or foreign revision", () => {
    const input = validInput();
    for (const service of SERVICES)
      input[`PWD_JOURNEY_${service.toUpperCase()}_ORIGIN`] =
        "https://api.smarttransport.tw";
    input.PWD_JOURNEY_API_SHA = "30b10d7";
    input.PWD_JOURNEY_FLEET_REVISION = revisionOf("agency");
    let error: unknown;
    try {
      loadSharedDevJourneyConfig(input);
    } catch (caught) {
      error = caught;
    }
    const fields = (error as JourneyInputError).rejectedFields.map(
      (row) => row.field,
    );
    expect(fields).toHaveLength(7);
    expect(fields).toContain("PWD_JOURNEY_API_SHA");
    expect(fields).toContain("PWD_JOURNEY_FLEET_REVISION");
  });

  it.each([
    "someone.else@mail.drts.test",
    "journey.box@other.drts.test",
    "journey.box2+tenant@mail.drts.test",
    "journey.box+tenant@mail.drts.test.evil.example",
    "journey.box+@mail.drts.test",
    "journey.box+a,victim@mail.drts.test",
    "journey.box+a@x@mail.drts.test",
    "journey.box+tenant\r\n@mail.drts.test",
  ])(
    "rejects recipient %s before any invitation or reset",
    async (recipient) => {
      const { world, options } = createOfflineWorld();
      expect(isAuthorizedRecipient(recipient, MAILBOX)).toBe(false);
      const error = await inputErrorOf({
        ...options,
        input: { ...validInput(), PWD_JOURNEY_FLEET_RECIPIENT: recipient },
      });
      expect(error.rejectedFields).toEqual([
        {
          field: "PWD_JOURNEY_FLEET_RECIPIENT",
          reason: "not_the_test_mailbox_or_its_alias",
        },
      ]);
      expect(error.message).not.toContain(recipient);
      expect(world.calls).toEqual([]);
      expect(world.browserCalls).toBe(0);
      expect(world.mailboxCalls).toBe(0);
      expect(world.apiCalls).toBe(0);
      expect(world.deploymentCalls).toBe(0);
    },
  );

  it("rejects malformed mailbox and whitespace-padded recipient", () => {
    expect(isAuthorizedRecipient(MAILBOX, "not-a-mailbox")).toBe(false);
    expect(isAuthorizedRecipient(` ${MAILBOX} `, MAILBOX)).toBe(false);
  });

  it("accepts the mailbox itself but not one address for two accounts", () => {
    const input = validInput();
    input.PWD_JOURNEY_TENANT_RECIPIENT = MAILBOX.toUpperCase();
    expect(loadSharedDevJourneyConfig(input).recipients.tenant).toBe(MAILBOX);
    input.PWD_JOURNEY_AGENCY_RECIPIENT = MAILBOX;
    expect(() => loadSharedDevJourneyConfig(input)).toThrow(
      "recipient_already_used",
    );
  });
});

describe("PWD-LOGIN-012-DEV: offline journey", () => {
  it("walks the four portals in the spec's order and keeps secrets out of the receipt", async () => {
    const { world, options, saved } = createOfflineWorld();
    const receipt = await runSharedDevPasswordJourney(options);

    expect(receipt.portals.map((row) => row.failure)).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(receipt.outcome).toBe("passed");
    const invitedPortal = (portal: string, path: string) => [
      `${portal}:open`,
      "api:/api/identity/step-up-proofs",
      `api:${path}`,
      ...[
        "accept",
        "totp-enroll",
        "totp-confirm",
        "logout",
        "login",
        "login+totp",
        "logout",
        "reset-request",
        "reset-confirm",
        "login+totp",
        "login+totp",
        "close",
      ].map((action) => `${portal}:${action}`),
    ];
    expect(world.calls).toEqual([
      ...invitedPortal("tenant", "/api/tenant/users"),
      ...[
        "open",
        "gate",
        "login+totp",
        "logout",
        "reset-request",
        "reset-confirm",
        "login+totp",
        "login+totp",
        "close",
      ].map((action) => `enterprise:${action}`),
      ...invitedPortal(
        "agency",
        "/api/platform-admin/agencies/agency-dev-001/invitations",
      ),
      ...invitedPortal(
        "fleet",
        "/api/admin/fleet-partners/fleet-dev-001/invitations",
      ),
    ]);
    // Never two failed logins in a row on one account.
    expect(world.logins.map((login) => login.status).join(",")).not.toContain(
      "401,401",
    );

    expect(
      receipt.portals.map((row) => row.steps.map((step) => step.step)),
    ).toEqual(
      [1, 2, 3, 4].map((number) =>
        (number === 2
          ? ["a", "b", "c", "d", "d2", "e"]
          : ["_invite", "a", "b", "c", "d", "d2", "e", "e2", "f", "f2", "g"]
        ).map((letter) => `${number}${letter}`),
      ),
    );
    for (const [index, portal] of (
      ["tenant", "enterprise", "agency", "fleet"] as const
    ).entries()) {
      const row = receipt.portals[index]!;
      expect(row).toMatchObject({
        origin: originOf(portal),
        sha: shaOf(portal),
        revision: revisionOf(portal),
        observedSha: shaOf(portal),
        observedRevision: revisionOf(portal),
        status: "passed",
      });
      for (const step of row.steps) {
        const hidden = /^[134](_invite|a|c)$/.test(step.step);
        expect(step.screenshot).toBe(
          hidden
            ? null
            : `.artifacts/agency-portal-business/shared-dev-password-journey/${step.step}.png`,
        );
      }
    }

    // Exactly 3 invitations issued (tenant, agency, fleet); enterprise shares tenant.
    expect(
      world.calls.filter(
        (call) =>
          call.startsWith("api:") &&
          call !== "api:/api/identity/step-up-proofs",
      ),
    ).toEqual([
      "api:/api/tenant/users",
      "api:/api/platform-admin/agencies/agency-dev-001/invitations",
      "api:/api/admin/fleet-partners/fleet-dev-001/invitations",
    ]);
    expect(receipt.portals[1]!.invitationModel).toEqual({
      kind: "shared_invitation",
      sharedWithPortal: "tenant-console-web",
      hasSeparateInvitationUrl: false,
      passwordResetEmailPortal: "tenant-console-web",
    });
    for (const directIndex of [0, 2, 3]) {
      expect(receipt.portals[directIndex]!.invitationModel).toMatchObject({
        kind: "direct_invitation",
        sharedWithPortal: null,
        hasSeparateInvitationUrl: true,
      });
    }
    expect(receipt.generatedAt).toBe(new Date(world.now()).toISOString());

    // One save per step, one per portal and the final one.
    expect(saved).toHaveLength(39 + 4 + 1);
    expect(JSON.parse(saved.at(-1)!)).toEqual(receipt);
    expect(world.secrets.length).toBeGreaterThan(40);
    expect(world.mailSentinels.length).toBe(7);
    for (const text of saved) {
      for (const value of world.secrets) expect(text).not.toContain(value);
      for (const value of world.mailSentinels)
        expect(text).not.toContain(value);
      expect(text).not.toContain("@");
      expect(text).not.toContain("Accept your invitation");
      expect(text).not.toContain("Reset your password");
      expect(text).not.toContain("pwd-login-012_ready");
      expect(text).not.toContain("local_smtp_sim");
      expect(text).not.toContain("127_0_0_1");
      expect(text).not.toContain("hosted_rehearsal_uses_smtp_sim");
    }
  });

  it("labels generated codes as simulated and doubles as an offline test", async () => {
    const { options } = createOfflineWorld();
    const receipt = await runSharedDevPasswordJourney(options);
    expect(receipt.totpSource).toEqual({
      kind: "programmatic",
      label: SIMULATED_AUTHENTICATOR_DEVICE_LABEL,
      physicalAuthenticator: false,
    });
    expect(receipt.portals[0]!.steps.at(-1)!.totpSource).toBe(
      SIMULATED_AUTHENTICATOR_DEVICE_LABEL,
    );
    expect(receipt.evidenceClass).toBe("offline_test");
    expect(receipt.formalAcceptance).toBe("not_decided_here");
  });

  it.each(["api", "deployment", "mailbox", "browser"] as const)(
    "stays an offline test while %s is a double",
    async (part) => {
      const { options } = createOfflineWorld();
      const mixed = {
        ...options,
        clock: { ...options.clock!, provenance: "live" as const },
      };
      for (const name of ["api", "deployment", "mailbox", "browser"] as const)
        Object.assign(mixed, {
          [name]: {
            ...options[name],
            provenance: name === part ? "test_double" : "live",
          },
        });
      const receipt = await runSharedDevPasswordJourney(mixed);
      expect(receipt.evidenceClass).toBe("offline_test");
    },
  );

  it("stays an offline test when clock provenance is test_double", async () => {
    const { options } = createOfflineWorld();
    const receipt = await runSharedDevPasswordJourney({
      ...options,
      api: { ...options.api, provenance: "live" },
      deployment: { ...options.deployment, provenance: "live" },
      mailbox: { ...options.mailbox, provenance: "live" },
      browser: { ...options.browser, provenance: "live" },
      clock: { ...options.clock!, provenance: "test_double" },
    });
    expect(receipt.evidenceClass).toBe("offline_test");
  });

  it("never gives the TOTP secret to a physical source, nor calls its double physical", async () => {
    const { world, options } = createOfflineWorld();
    const requests: unknown[] = [];
    const receipt = await runSharedDevPasswordJourney({
      ...options,
      totp: {
        kind: "physical_authenticator",
        provenance: "test_double",
        readCode: async (request) => {
          requests.push(request);
          return "000000";
        },
      },
    });
    expect(requests[0]).toEqual({ portal: "tenant", purpose: "enroll" });
    expect(receipt.totpSource).toEqual({
      kind: "physical_authenticator",
      label: "test_double_of_physical_authenticator",
      physicalAuthenticator: false,
    });
    expect(rowOf(receipt, "tenant").failure).toEqual({
      after: "1b",
      code: "totp_enrollment_failed",
      status: 400,
    });
    expect(
      world.calls.filter((call) => call === "tenant:totp-confirm"),
    ).toEqual(["tenant:totp-confirm"]);
  });
});

describe("PWD-LOGIN-012-DEV: failures", () => {
  it.each(SERVICES)(
    "opens nothing when %s serves another version",
    async (service) => {
      const { world, options } = createOfflineWorld();
      world.deployed[service] = {
        sha: "f".repeat(40),
        revision: revisionOf(service),
      };
      const receipt = await runSharedDevPasswordJourney(options);
      expect(world.calls).toEqual([]);
      expect(world.browserCalls).toBe(0);
      expect(world.mailboxCalls).toBe(0);
      expect(world.apiCalls).toBe(0);
      expect(receipt.outcome).toBe("failed");
      const row = service === "api" ? receipt.api : rowOf(receipt, service);
      expect(row.observedSha).toBe("f".repeat(40));
      expect(service === "api" ? receipt.api.failure : "").toBe(
        service === "api" ? "deployment_mismatch" : "",
      );
      expect(
        receipt.portals.filter((entry) => entry.status === "failed"),
      ).toHaveLength(service === "api" ? 0 : 1);
    },
  );

  it("fails on another revision of the same SHA and on an unreadable deployment", async () => {
    const first = createOfflineWorld();
    first.world.deployed.agency = {
      sha: shaOf("agency"),
      revision: `${SHARED_DEV_SERVICES.agency.serviceName}-00043-xyz`,
    };
    const changed = await runSharedDevPasswordJourney(first.options);
    expect(rowOf(changed, "agency").failure?.code).toBe("deployment_mismatch");
    expect(first.world.browserCalls).toBe(0);
    expect(first.world.mailboxCalls).toBe(0);
    expect(first.world.apiCalls).toBe(0);

    const second = createOfflineWorld();
    second.options.deployment.read = async () => {
      throw new Error("denied");
    };
    const unreadable = await runSharedDevPasswordJourney(second.options);
    expect(unreadable.api.failure).toBe("deployment_unreadable");
    expect(second.world.calls).toEqual([]);
    expect(second.world.browserCalls).toBe(0);
    expect(second.world.mailboxCalls).toBe(0);
    expect(second.world.apiCalls).toBe(0);
  });

  it("fails a portal whose revision changes during its steps and stops remaining portals", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.sendResetMail;
    world.sendResetMail = (email, body) => {
      world.deployed.tenant = {
        sha: shaOf("tenant"),
        revision: `${SHARED_DEV_SERVICES.tenant.serviceName}-00099-new`,
      };
      original(email, body);
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure).toEqual({
      after: "1g",
      code: "deployment_mismatch",
      status: null,
    });
    for (const remaining of ["enterprise", "agency", "fleet"] as const) {
      expect(rowOf(receipt, remaining)).toMatchObject({
        status: "not_run",
        notRunReason: "deployment_check_failed",
      });
      expect(world.calls).not.toContain(`${remaining}:open`);
    }
  });

  it("stops before opening a portal whose deployment drifts before it starts", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.sendResetMail;
    world.sendResetMail = (email, body) => {
      if (world.calls.includes("enterprise:open")) {
        world.deployed.agency = {
          sha: "d".repeat(40),
          revision: revisionOf("agency"),
        };
      }
      original(email, body);
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "enterprise").status).toBe("passed");
    expect(rowOf(receipt, "agency").failure).toEqual({
      after: null,
      code: "deployment_mismatch",
      status: null,
    });
    expect(world.calls).not.toContain("agency:open");
    expect(world.calls).not.toContain(
      "api:/api/platform-admin/agencies/agency-dev-001/invitations",
    );
    expect(rowOf(receipt, "fleet")).toMatchObject({
      status: "not_run",
      notRunReason: "deployment_check_failed",
    });
  });

  it("stops remaining portals when API deployment drifts during a portal", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.sendResetMail;
    world.sendResetMail = (email, body) => {
      world.deployed.api = {
        sha: "c".repeat(40),
        revision: `${SHARED_DEV_SERVICES.api.serviceName}-00099-new`,
      };
      original(email, body);
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure).toEqual({
      after: "1g",
      code: "deployment_mismatch",
      status: null,
    });
    expect(receipt.api.failure).toBe("deployment_mismatch");
    for (const remaining of ["enterprise", "agency", "fleet"] as const) {
      expect(rowOf(receipt, remaining)).toMatchObject({
        status: "not_run",
        notRunReason: "deployment_check_failed",
      });
    }
  });

  it("stops before inviting when an API response comes from another SHA", async () => {
    const { world, options } = createOfflineWorld();
    world.apiSha = "e".repeat(40);
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure?.code).toBe("deployment_mismatch");
    expect(world.mails).toEqual([]);
  });

  it("reports a mail timeout and leaves the shared enterprise account alone", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.sendInvitationMail;
    world.sendInvitationMail = (email, subject, body) => {
      if (!email.includes("+tenant")) original(email, subject, body);
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure).toEqual({
      after: null,
      code: "mail_timeout",
      status: null,
    });
    expect(rowOf(receipt, "enterprise")).toMatchObject({
      status: "not_run",
      notRunReason: "shared_tenant_account_not_ready",
      steps: [],
    });
    expect(world.calls).not.toContain("enterprise:open");
    expect(rowOf(receipt, "agency").status).toBe("passed");
    expect(rowOf(receipt, "fleet").status).toBe("passed");
    expect(receipt.outcome).toBe("failed");
  });

  it("maps the existing observers' timeout stage and hides other mailbox errors", async () => {
    const { world, options, saved } = createOfflineWorld();
    world.waitForMail = async ({ recipient }) => {
      throw recipient.includes("+tenant")
        ? Object.assign(new Error("x"), {
            stage: "message_not_found_before_deadline",
          })
        : new Error(`imap login ${recipient} hunter2-password`);
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure?.code).toBe("mail_timeout");
    expect(rowOf(receipt, "agency").failure?.code).toBe("mailbox_unavailable");
    expect(saved.join("")).not.toContain("hunter2");
  });

  it("times out when the mailbox only contains old mail below baseline UID", async () => {
    const { world, options } = createOfflineWorld();
    // Pre-existing invitation mail before baseline UID (100).
    world.mails.push({
      uid: 99,
      recipients: ["journey.box+tenant@mail.drts.test"],
      subject: "You're invited to join your DRTS tenant workspace",
      body: `Accept your invitation: ${originOf("tenant")}/invite?token=ti_oldoldoldoldoldoldold`,
    });
    const original = world.sendInvitationMail;
    world.sendInvitationMail = (email, subject, body) => {
      if (!email.includes("+tenant")) original(email, subject, body);
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure).toEqual({
      after: null,
      code: "mail_timeout",
      status: null,
    });
    expect(world.calls).not.toContain("tenant:accept");
  });

  it("refuses mail with a mismatched subject", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.waitForMail;
    world.waitForMail = async (request) => {
      const mail = await original(request);
      if (!mail) return null;
      return request.recipient.includes("+tenant")
        ? { ...mail, subject: "Unrelated notification" }
        : mail;
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure?.code).toBe(
      "mail_subject_mismatch",
    );
    expect(world.calls).not.toContain("tenant:accept");
  });

  it("refuses an old mail by UID", async () => {
    const { world, options } = createOfflineWorld();
    world.waitForMail = async ({ recipient }) => ({
      uid: 100,
      recipients: [recipient],
      body: "",
    });
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure?.code).toBe("mail_stale");
    expect(world.calls).not.toContain("tenant:accept");
  });

  it("refuses an earlier invitation that arrives late with a new UID", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.sendInvitationMail;
    world.sendInvitationMail = (email, subject, body) =>
      original(
        email,
        subject,
        body.replace(
          /expires at \S+\./,
          "expires at 2026-01-01T00:00:00.000Z.",
        ),
      );
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "fleet").failure?.code).toBe("mail_stale");
    expect(world.calls).not.toContain("fleet:accept");
  });

  it("refuses mail for another recipient or with a link to another portal", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.waitForMail;
    world.waitForMail = async (request) => {
      const mail = await original(request);
      if (!mail) return null;
      return request.recipient.includes("+tenant")
        ? { ...mail, recipients: ["someone@mail.drts.test"] }
        : {
            ...mail,
            body: mail.body.replace(originOf("agency"), originOf("fleet")),
          };
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure?.code).toBe(
      "mail_recipient_mismatch",
    );
    expect(rowOf(receipt, "agency").failure?.code).toBe("mail_link_unexpected");
  });

  it.each([401, 423, 429, 500])(
    "stops the portal on the first failed login (%i) without another attempt",
    async (status) => {
      const { world, options } = createOfflineWorld();
      const original = world.login;
      world.login = async (portal, email, password, code) =>
        portal === "agency" && code
          ? { status, otp: false }
          : original(portal, email, password, code);
      const receipt = await runSharedDevPasswordJourney(options);
      expect(rowOf(receipt, "agency").failure).toEqual({
        after: "3d2",
        code: "login_failed",
        status,
      });
      // Initial login, the expected no-code refusal, then the failure.
      expect(
        world.logins
          .filter((login) => login.portal === "agency")
          .map((login) => login.status),
      ).toEqual([200, 401, status]);
      expect(
        world.calls.filter((call) => call.startsWith("agency:")).at(-1),
      ).toBe("agency:close");
      expect(rowOf(receipt, "fleet").status).toBe("passed");
    },
  );

  it("stops when a login throws, without retrying or quoting the error", async () => {
    const { world, options, saved } = createOfflineWorld();
    const original = world.login;
    world.login = async (portal, email, password, code) => {
      if (portal === "enterprise")
        throw new Error(`fill("${password}") timed out`);
      return original(portal, email, password, code);
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "enterprise").failure).toEqual({
      after: "2a",
      code: "unexpected_error",
      status: null,
    });
    expect(
      world.calls.filter((call) => call === "enterprise:login+totp"),
    ).toHaveLength(1);
    expect(saved.join("")).not.toContain("timed out");
  });

  it("fails when the second factor or the password replacement is not enforced", async () => {
    const { world, options } = createOfflineWorld();
    const original = world.login;
    const seen = new Set<string>();
    world.login = async (portal, email, password, code) => {
      const result = await original(portal, email, password, code);
      if (portal === "tenant" && !code) return { status: 200, otp: false };
      if (portal === "fleet" && code && result.status === 401) {
        seen.add(portal);
        return { status: 200, otp: true };
      }
      return result;
    };
    const receipt = await runSharedDevPasswordJourney(options);
    expect(rowOf(receipt, "tenant").failure?.code).toBe(
      "second_factor_not_enforced",
    );
    expect(rowOf(receipt, "fleet").failure?.code).toBe(
      "replaced_password_accepted",
    );
    expect(seen.size).toBe(1);
  });
});
