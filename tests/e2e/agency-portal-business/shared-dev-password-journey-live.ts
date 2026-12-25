/**
 * Connects shared-dev-password-journey.ts to shared dev: the browser, the API
 * sender, the Cloud Run version reader and the test mailbox. Started only by
 * .github/workflows/shared-dev-password-journey.yml, one command per step:
 *
 *   before     read six services, require the expected SHA, save the snapshot
 *   preflight  check that the three aliases may receive mail; sends nothing
 *   run        the journey, its cleanup and the receipt
 *   after      read the six services again and compare with the snapshot
 *   scan       look for addresses and credentials in the text evidence
 *
 * The repository and its logs are public. Everything printed here is a fixed
 * sentence, a service name, a status or an alias tag. The TOTP device is the
 * RFC 6238 simulation from totp-authenticator-fixture.ts, and the receipt says
 * so.
 *
 * Each factory takes replacements for its outside calls. A part built with one
 * is a `test_double`, so its receipt can only be an offline test.
 */
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { Browser } from "@playwright/test";

import { AGENCY_LOCALE_COOKIE } from "../../../apps/agency-portal-web/lib/locale-config";
import {
  isAcceptedPostMutationStatus,
  normalizeApiResponse,
  parseAdminTokenAck,
  parseSessionResponse,
  requireCandidateShaHeader,
} from "../fleet-human-role-hosted/protocol";
import {
  ENGLISH_PORTALS,
  JourneyInputError,
  SHARED_DEV_SERVICES,
  createPlaywrightPortalBrowser,
  runSharedDevPasswordJourney,
  type JourneyApi,
  type JourneyDeploymentReader,
  type JourneyInput,
  type JourneyMail,
  type JourneyMailbox,
  type JourneyReceipt,
  type JourneyService,
  type PortalBrowser,
  type Provenance,
  type SharedDevJourneyOptions,
} from "./shared-dev-password-journey";

const PROJECT = "drts-dev-devcc-20260825";
const REGION = "us-central1";
const EVIDENCE_DIR = ".artifacts/shared-dev-password-journey";

/** Its message is safe to print; no other error's is. */
export class LiveJourneyError extends Error {}

const provenanceOf = (replacement: unknown): Provenance =>
  replacement === undefined ? "live" : "test_double";

function at(value: unknown, ...keys: (string | number)[]): unknown {
  return keys.reduce<unknown>(
    (current, key) =>
      current && typeof current === "object"
        ? (current as Record<string | number, unknown>)[key]
        : undefined,
    value,
  );
}

// ---------------------------------------------------------------------------
// Deployment reader
// ---------------------------------------------------------------------------

/** The private admin site only issues the platform-admin session. */
export type LiveService = JourneyService | "admin";

const LIVE_SERVICES: Readonly<
  Record<LiveService, { serviceName: string; host: string }>
> = {
  ...SHARED_DEV_SERVICES,
  admin: {
    serviceName: "drts-dev-platform-admin-web",
    host: "drts-dev-platform-admin-web-r6ykdme3wa-uc.a.run.app",
  },
};
const LIVE_SERVICE_NAMES = Object.keys(LIVE_SERVICES) as LiveService[];
const PORTALS = ["tenant", "enterprise", "agency", "fleet"] as const;

export const liveOrigin = (service: LiveService) =>
  `https://${LIVE_SERVICES[service].host}`;

export interface RuntimeRow {
  service: string;
  origin: string;
  sha: string;
  revision: string;
}
export type RuntimeSnapshot = Record<LiveService, RuntimeRow>;

/**
 * The rules of runtime-check.py `validate_service`: a finished rollout with all
 * traffic on it. Also requires the service to own the origin under test.
 */
export function readServingRevision(
  service: LiveService,
  value: unknown,
): RuntimeRow {
  const { serviceName } = LIVE_SERVICES[service];
  const origin = liveOrigin(service);
  const refuse = (reason: string) =>
    new LiveJourneyError(`${serviceName}: ${reason}`);
  const status = at(value, "status");
  const revision = at(status, "latestReadyRevisionName");
  if (
    typeof revision !== "string" ||
    !revision ||
    revision !== at(status, "latestCreatedRevisionName")
  )
    throw refuse("rollout is not stable");

  const traffic = at(status, "traffic");
  const serving = (Array.isArray(traffic) ? traffic : []).filter(
    // A tagged revision without traffic does not serve the origin.
    (target) => (at(target, "percent") ?? 0) !== 0,
  );
  const total = serving.reduce<number>((sum, target) => {
    const percent = at(target, "percent");
    return at(target, "revisionName") === revision &&
      Number.isInteger(percent) &&
      (percent as number) > 0
      ? sum + (percent as number)
      : NaN;
  }, 0);
  if (total !== 100) throw refuse("traffic is not all on the ready revision");

  const env = at(value, "spec", "template", "spec", "containers", 0, "env");
  const sha = at(
    (Array.isArray(env) ? env : []).find(
      (entry) => at(entry, "name") === "DRTS_CANDIDATE_SHA",
    ),
    "value",
  );
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha))
    throw refuse("no full commit SHA on the revision");

  // A service can have two default URLs; the annotation lists both.
  let urls: unknown;
  try {
    urls = JSON.parse(
      String(
        at(value, "metadata", "annotations", "run.googleapis.com/urls") ?? "[]",
      ),
    );
  } catch {
    urls = [];
  }
  if (
    at(status, "url") !== origin &&
    !(Array.isArray(urls) && urls.includes(origin))
  )
    throw refuse("does not serve the expected origin");
  return { service: serviceName, origin, sha, revision };
}

export type DescribeService = (serviceName: string) => Promise<unknown>;

const describeWithGcloud: DescribeService = async (serviceName) => {
  const { stdout } = await promisify(execFile)(
    "gcloud",
    [
      "run",
      "services",
      "describe",
      serviceName,
      `--project=${PROJECT}`,
      `--region=${REGION}`,
      "--format=json",
    ],
    { timeout: 45_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
};

export function createDeploymentReader(
  describe?: DescribeService,
): JourneyDeploymentReader & {
  readRow(service: LiveService): Promise<RuntimeRow>;
} {
  const readRow = async (service: LiveService) => {
    const { serviceName } = LIVE_SERVICES[service];
    let value: unknown;
    try {
      value = await (describe ?? describeWithGcloud)(serviceName);
    } catch {
      // gcloud errors name the account.
      throw new LiveJourneyError(`${serviceName}: metadata unavailable`);
    }
    return readServingRevision(service, value);
  };
  return {
    provenance: provenanceOf(describe),
    readRow,
    async read(service, origin) {
      const row = await readRow(service);
      if (row.origin !== origin)
        throw new LiveJourneyError(`${row.service}: unexpected origin`);
      return { sha: row.sha, revision: row.revision };
    },
  };
}

export async function readRuntime(
  reader: { readRow(service: LiveService): Promise<RuntimeRow> },
  expectedSha: string,
): Promise<RuntimeSnapshot> {
  const rows = await Promise.all(LIVE_SERVICE_NAMES.map(reader.readRow));
  const other = rows.filter((row) => row.sha !== expectedSha);
  if (other.length > 0)
    throw new LiveJourneyError(
      `Not the expected SHA: ${other.map((row) => row.service).join(", ")}.`,
    );
  return Object.fromEntries(
    LIVE_SERVICE_NAMES.map((service, index) => [service, rows[index]!]),
  ) as RuntimeSnapshot;
}

export function changedServices(
  before: RuntimeSnapshot,
  now: RuntimeSnapshot,
): string[] {
  return LIVE_SERVICE_NAMES.filter(
    (service) =>
      JSON.stringify(before[service]) !== JSON.stringify(now[service]),
  ).map((service) => LIVE_SERVICES[service].serviceName);
}

/** The metadata above is not proof of what the public address answers. */
async function requirePortalsAnswer(
  expectedSha: string,
  fetcher: typeof fetch,
) {
  for (const portal of PORTALS) {
    const response = await fetcher(`${liveOrigin(portal)}/login`, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (
      response?.status !== 200 ||
      response.headers.get("x-drts-candidate-sha") !== expectedSha
    )
      throw new LiveJourneyError(
        `${LIVE_SERVICES[portal].serviceName}: /login did not answer with the expected SHA.`,
      );
  }
}

// ---------------------------------------------------------------------------
// API sender
// ---------------------------------------------------------------------------

/**
 * A step-up proof needs a sign-in from the last 15 minutes, and the journey can
 * take longer, so a new admin session replaces one older than this.
 */
const ADMIN_SESSION_MAX_AGE_MS = 5 * 60_000;
/** The invitation routes send the mail before they answer. */
const API_TIMEOUT_MS = 60_000;

export interface LiveApi extends JourneyApi {
  /** Signs out every admin session made here. False if one may still be open. */
  close(): Promise<boolean>;
}

export function createLiveApi(options: {
  expectedSha: string;
  apiIdToken: string;
  adminIdToken: string;
  replace?: {
    fetch: typeof fetch;
    nowMs: () => number;
  };
}): LiveApi {
  const { replace } = options;
  const fetcher = replace?.fetch ?? fetch;
  const nowMs = replace?.nowMs ?? Date.now;
  /** Every session made here, also one that failed its check below. */
  const opened: string[] = [];
  let current: { token: string; signedInAt: number } | null = null;

  /**
   * The same exchange and readback as `mintAdminSession` in
   * fleet-human-roles.ts. That file is a command of its own; this uses the
   * parsers it shares.
   */
  async function signInAdmin(): Promise<string> {
    const exchange = await request(
      "admin",
      "POST",
      "/control-plane-proxy/auth/token",
      {},
      {},
      null,
    );
    const body = normalizeApiResponse(exchange.body);
    if (!isAcceptedPostMutationStatus(exchange.status))
      throw new LiveJourneyError(`Admin sign-in: HTTP ${exchange.status}.`);
    const { token, sessionId } = parseAdminTokenAck(body);
    opened.push(token);
    requireCandidateShaHeader(exchange.candidateSha, options.expectedSha);

    const readback = await request(
      "api",
      "GET",
      "/api/auth/session",
      {},
      undefined,
      token,
    );
    requireCandidateShaHeader(readback.candidateSha, options.expectedSha);
    if (readback.status !== 200)
      throw new LiveJourneyError(`Admin session: HTTP ${readback.status}.`);
    const identity = parseSessionResponse(normalizeApiResponse(readback.body));
    if (
      identity.realm !== "platform" ||
      identity.actorType !== "platform_admin" ||
      (sessionId !== undefined && identity.sessionId !== sessionId)
    )
      throw new LiveJourneyError("Admin sign-in gave another identity.");
    return token;
  }

  /** The proof and the action that uses it must share one session. */
  async function adminToken(startsAction: boolean) {
    if (
      !current ||
      (startsAction && nowMs() - current.signedInAt > ADMIN_SESSION_MAX_AGE_MS)
    )
      current = { token: await signInAdmin(), signedInAt: nowMs() };
    return current.token;
  }

  async function request(
    service: "api" | "admin",
    method: string,
    pathname: string,
    headers: Record<string, string>,
    body: unknown,
    token: string | null,
  ) {
    const response = await fetcher(new URL(pathname, liveOrigin(service)), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      headers: {
        ...headers,
        "content-type": "application/json",
        // Cloud Run reads its own header, which leaves `authorization` empty
        // on an anonymous request (see `call` in fleet-human-roles.ts).
        "x-serverless-authorization": `Bearer ${service === "admin" ? options.adminIdToken : options.apiIdToken}`,
        ...(token === null
          ? {}
          : { "x-drts-authorization": `Bearer ${token}` }),
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    });
    return {
      status: response.status,
      body: (await response.json().catch(() => null)) as unknown,
      candidateSha: response.headers.get("x-drts-candidate-sha"),
    };
  }

  return {
    provenance: provenanceOf(replace),
    async send({ method, path: pathname, headers, body, anonymous }) {
      const token = anonymous
        ? null
        : await adminToken(pathname === "/api/identity/step-up-proofs");
      return request("api", method, pathname, headers, body, token);
    },
    async close() {
      let allClosed = true;
      current = null;
      for (const token of opened.splice(0)) {
        const answer = await request(
          "api",
          "POST",
          "/api/auth/logout",
          {},
          {},
          token,
        ).catch(() => null);
        if (
          !answer ||
          answer.status >= 300 ||
          at(answer.body, "data", "revoked") !== true
        )
          allClosed = false;
      }
      return allClosed;
    },
  };
}

// ---------------------------------------------------------------------------
// Mailbox
// ---------------------------------------------------------------------------

const MAILBOX_HELPER = fileURLToPath(
  new URL("./shared-dev-journey-mailbox.py", import.meta.url),
);

export class MailboxHelperError extends Error {
  constructor(
    readonly stage: string,
    readonly missingAliases: readonly string[] = [],
  ) {
    super(stage);
  }
}

/** Runs the Python helper once and returns its answer without printing it. */
export type AskMailbox = (
  request: Record<string, unknown>,
  timeoutMs: number,
) => Promise<unknown>;

export function askMailboxHelper(
  request: Record<string, unknown>,
  timeoutMs: number,
  command: readonly [string, ...string[]] = ["python3", "-B", MAILBOX_HELPER],
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const [program, ...args] = command;
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      // Not left to "close": a gcloud it started can hold the pipe open.
      reject(new MailboxHelperError("mailbox_helper_timeout"));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    // A helper that ends early closes stdin; its answer says why.
    child.stdin.on("error", () => undefined);
    child.on("error", () => {
      clearTimeout(timer);
      reject(new MailboxHelperError("mailbox_helper_unavailable"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let answer: unknown;
      try {
        answer = JSON.parse(output);
      } catch {
        return reject(new MailboxHelperError("mailbox_helper_invalid_answer"));
      }
      if (code === 0) return resolve(answer);
      const stage = at(answer, "error", "stage");
      const missing = at(answer, "error", "missing_aliases");
      reject(
        new MailboxHelperError(
          typeof stage === "string" ? stage : "mailbox_observation_failed",
          Array.isArray(missing) ? missing.map(String) : [],
        ),
      );
    });
    child.stdin.end(JSON.stringify(request));
  });
}

export function createLiveMailbox(ask?: AskMailbox): JourneyMailbox {
  const send: AskMailbox = ask ?? askMailboxHelper;
  return {
    provenance: provenanceOf(ask),
    async baselineUid() {
      const uid = at(await send({ mode: "baseline" }, 90_000), "baseline_uid");
      if (!Number.isInteger(uid))
        throw new MailboxHelperError("mailbox_helper_invalid_answer");
      return uid as number;
    },
    async waitForMail(request): Promise<JourneyMail> {
      const answer = await send(
        {
          mode: "observe",
          recipient: request.recipient,
          subject: request.subject,
          min_uid: request.afterUid,
          timeout_seconds: Math.floor(request.timeoutMs / 1000),
          ...(request.expectedExpiresAt === undefined
            ? {}
            : { expected_expires_at: request.expectedExpiresAt }),
        },
        // Below the runner's own limit of five seconds past the deadline.
        request.timeoutMs + 4_000,
      );
      const [uid, recipients, subject, link, expiresAt] = [
        "uid",
        "recipients",
        "subject",
        "link",
        "expires_at",
      ].map((key) => at(answer, key));
      if (
        !Number.isInteger(uid) ||
        !Array.isArray(recipients) ||
        typeof subject !== "string" ||
        typeof link !== "string"
      )
        throw new MailboxHelperError("mailbox_helper_invalid_answer");
      return {
        uid: uid as number,
        recipients: recipients.map(String),
        subject,
        // The helper passes on these lines only, in the product's own wording.
        body:
          typeof expiresAt === "string"
            ? `Accept your invitation: ${link}\nThis invitation expires at ${expiresAt}.\n`
            : `Reset your password: ${link}\n`,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Browser
// ---------------------------------------------------------------------------

/** The four portals are public on shared dev, so no invoker header is added. */
export async function createLiveBrowser(
  launch?: () => Promise<Browser>,
): Promise<{ portals: PortalBrowser; close(): Promise<void> }> {
  const browser = await (launch
    ? launch()
    : import("@playwright/test").then(({ chromium }) => chromium.launch()));
  return {
    portals: createPlaywrightPortalBrowser({
      browser,
      provenance: provenanceOf(launch),
      openContext: async ({ portal, origin }, storageState) => {
        const context = await browser.newContext({
          viewport: { width: 1440, height: 1000 },
          timezoneId: "Asia/Taipei",
          // A service worker's requests would not reach waitForResponse.
          serviceWorkers: "block",
          ...(storageState ? { storageState } : {}),
        });
        // The visitor's own language choice, as the portal's switch stores it.
        if (ENGLISH_PORTALS.has(portal))
          await context.addCookies([
            { name: AGENCY_LOCALE_COOKIE, value: "en", url: origin },
          ]);
        return context;
      },
    }),
    close: () => browser.close(),
  };
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

const LEAK_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["address", /@/],
  ["jwt", /eyJ[A-Za-z0-9_-]{8,}/],
  ["one_time_link", /[?&]token=(?!\[REDACTED_TOKEN\])/i],
  ["opaque_token", /\b(?:ai|ti|fi|prt|pwr|stepup)_[A-Za-z0-9_-]{12,}/],
  ["otpauth_uri", /otpauth:/i],
  ["recovery_code", /\b[A-Z2-9]{4}(?:-[A-Z2-9]{4})+\b/],
  ["totp_secret", /\b[A-Z2-7]{32,}\b/],
  ["bearer", /\bBearer\s/i],
];

/** Names what kind of value was found, never the value. */
export function findEvidenceLeaks(text: string): string[] {
  return LEAK_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(
    ([kind]) => kind,
  );
}

const TEXT_EVIDENCE = [
  "runtime-before.json",
  "runtime-after.json",
  "receipt.json",
] as const;

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export type LiveEnv = Readonly<Record<string, string | undefined>>;

export interface LiveReplacements {
  describe?: DescribeService;
  fetch?: typeof fetch;
  api?: NonNullable<Parameters<typeof createLiveApi>[0]["replace"]>;
  askMailbox?: AskMailbox;
  /** Stands in for Playwright's portals, not only for the browser program. */
  portals?: PortalBrowser;
  clock?: SharedDevJourneyOptions["clock"];
  mailTimeoutMs?: number;
}

function required(env: LiveEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new LiveJourneyError(`${name} is required.`);
  return value;
}

function requireSharedDevRunner(env: LiveEnv) {
  if (env.GITHUB_ACTIONS !== "true")
    throw new LiveJourneyError("Only the hosted workflow may run this.");
  if (env.DEV_GCP_PROJECT_ID !== PROJECT || env.DEV_GCP_REGION !== REGION)
    throw new LiveJourneyError("Not the shared dev project and region.");
  const expectedSha = required(env, "EXPECTED_RUNTIME_SHA");
  if (!/^[0-9a-f]{40}$/.test(expectedSha))
    throw new LiveJourneyError("EXPECTED_RUNTIME_SHA must be a full SHA.");
  return expectedSha;
}

async function resolveRecipients(
  env: LiveEnv,
  before: RuntimeSnapshot,
  ask: AskMailbox,
) {
  const aliases = {
    tenant: required(env, "PWD_JOURNEY_TENANT_ALIAS"),
    agency: required(env, "PWD_JOURNEY_AGENCY_ALIAS"),
    fleet: required(env, "PWD_JOURNEY_FLEET_ALIAS"),
  };
  try {
    const answer = await ask(
      { mode: "resolve", aliases, revision: before.api.revision },
      120_000,
    );
    const read = (...keys: string[]) => String(at(answer, ...keys) ?? "");
    return {
      PWD_JOURNEY_MAILBOX: read("mailbox"),
      PWD_JOURNEY_TENANT_RECIPIENT: read("recipients", "tenant"),
      PWD_JOURNEY_AGENCY_RECIPIENT: read("recipients", "agency"),
      PWD_JOURNEY_FLEET_RECIPIENT: read("recipients", "fleet"),
    };
  } catch (error) {
    if (!(error instanceof MailboxHelperError)) throw error;
    throw new LiveJourneyError(
      error.missingAliases.length > 0
        ? `Add these mailbox aliases to drts-dev-smtp-recipient-allowlist as full addresses, then deploy: ${error.missingAliases.join(", ")}.`
        : `Recipient check failed: ${error.stage}.`,
    );
  }
}

function journeyInput(
  env: LiveEnv,
  before: RuntimeSnapshot,
  recipients: JourneyInput,
): JourneyInput {
  const input: Record<string, string | undefined> = { ...recipients };
  for (const service of Object.keys(SHARED_DEV_SERVICES) as JourneyService[]) {
    const prefix = `PWD_JOURNEY_${service.toUpperCase()}`;
    input[`${prefix}_ORIGIN`] = before[service].origin;
    input[`${prefix}_SHA`] = before[service].sha;
    input[`${prefix}_REVISION`] = before[service].revision;
  }
  for (const name of [
    "PWD_JOURNEY_TENANT_ID",
    "PWD_JOURNEY_AGENCY_ID",
    "PWD_JOURNEY_FLEET_PARTNER_ID",
    "PWD_JOURNEY_FLEET_ENTRY_SLUG",
  ])
    input[name] = env[name];
  return input;
}

export function summarize(receipt: JourneyReceipt, sessionsClosed: boolean) {
  const lines = [
    `Evidence class: ${receipt.evidenceClass}; TOTP: ${receipt.totpSource.label}.`,
    ...receipt.portals.map((row) => {
      const stop = row.failure
        ? ` after ${row.failure.after ?? "no step"}: ${row.failure.code}${row.failure.status === null ? "" : ` (HTTP ${row.failure.status})`}`
        : row.notRunReason
          ? `: ${row.notRunReason}`
          : "";
      return `${row.portal}: ${row.status}, ${row.steps.length} steps${stop}`;
    }),
    ...receipt.cleanup.map(
      (row) =>
        `${row.account} account: member ${row.member}, TOTP ${row.totp}; ${row.reusable ? "alias can be used again" : "next run needs a new alias"}`,
    ),
    `Admin sessions closed: ${sessionsClosed ? "yes" : "no"}.`,
  ];
  const passed =
    receipt.outcome === "passed" &&
    receipt.cleanup.every((row) => row.reusable) &&
    sessionsClosed;
  return { lines, passed };
}

/** Returns the exit code. `print` gets fixed text only. */
export async function runLiveCommand(
  command: string | undefined,
  env: LiveEnv,
  options: {
    evidenceDir?: string;
    replace?: LiveReplacements;
    print?: (line: string) => void;
  } = {},
): Promise<number> {
  const directory = options.evidenceDir ?? EVIDENCE_DIR;
  const replace = options.replace ?? {};
  const print = options.print ?? ((line) => console.log(line));
  const file = (name: string) => path.join(directory, name);
  const save = (name: string, value: unknown) =>
    writeFile(file(name), `${JSON.stringify(value, null, 2)}\n`);
  const savedRuntime = async () =>
    JSON.parse(
      await readFile(file("runtime-before.json"), "utf8"),
    ) as RuntimeSnapshot;
  const ask = replace.askMailbox ?? askMailboxHelper;

  try {
    await mkdir(directory, { recursive: true });
    if (command === "scan") {
      let clean = true;
      for (const name of TEXT_EVIDENCE) {
        const text = await readFile(file(name), "utf8").catch(() => null);
        const leaks = text === null ? [] : findEvidenceLeaks(text);
        if (leaks.length > 0) clean = false;
        print(
          `${name}: ${text === null ? "not written" : leaks.length > 0 ? `contains ${leaks.join(", ")}` : "clean"}`,
        );
      }
      return clean ? 0 : 1;
    }

    const expectedSha = requireSharedDevRunner(env);
    const reader = createDeploymentReader(replace.describe);
    switch (command) {
      case "before": {
        const rows = await readRuntime(reader, expectedSha);
        await requirePortalsAnswer(expectedSha, replace.fetch ?? fetch);
        await save("runtime-before.json", rows);
        if (env.GITHUB_OUTPUT)
          await appendFile(
            env.GITHUB_OUTPUT,
            `api_origin=${rows.api.origin}\nadmin_origin=${rows.admin.origin}\n`,
          );
        print("All six services run the expected SHA.");
        return 0;
      }
      case "preflight": {
        await resolveRecipients(env, await savedRuntime(), ask);
        print("The SMTP allowlist contains all three aliases.");
        return 0;
      }
      case "run": {
        const before = await savedRuntime();
        const recipients = await resolveRecipients(env, before, ask);
        const api = createLiveApi({
          expectedSha,
          apiIdToken: required(env, "PWD_JOURNEY_API_ID_TOKEN"),
          adminIdToken: required(env, "PWD_JOURNEY_ADMIN_ID_TOKEN"),
          ...(replace.api ? { replace: replace.api } : {}),
        });
        const browser = replace.portals
          ? { portals: replace.portals, close: async () => undefined }
          : await createLiveBrowser();
        let receipt: JourneyReceipt;
        let sessionsClosed = false;
        try {
          receipt = await runSharedDevPasswordJourney({
            input: journeyInput(env, before, recipients),
            api,
            deployment: reader,
            mailbox: createLiveMailbox(replace.askMailbox),
            browser: browser.portals,
            totp: { kind: "programmatic" },
            ...(replace.clock ? { clock: replace.clock } : {}),
            ...(replace.mailTimeoutMs
              ? { mailTimeoutMs: replace.mailTimeoutMs }
              : {}),
            screenshotDir: file("screenshots"),
            saveReceipt: (serialized) =>
              writeFile(file("receipt.json"), serialized),
          });
        } finally {
          sessionsClosed = await api.close();
          await browser.close();
        }
        const { lines, passed } = summarize(receipt, sessionsClosed);
        lines.forEach(print);
        return passed ? 0 : 1;
      }
      case "after": {
        const before = await savedRuntime();
        const now = await readRuntime(reader, expectedSha);
        const changed = changedServices(before, now);
        await save("runtime-after.json", now);
        print(
          changed.length > 0
            ? `Changed during the run: ${changed.join(", ")}.`
            : "All six services kept their revision.",
        );
        return changed.length > 0 ? 1 : 0;
      }
      default:
        throw new LiveJourneyError(
          "Use before, preflight, run, after or scan.",
        );
    }
  } catch (error) {
    // Other errors may quote a URL, an address or a response.
    print(
      error instanceof LiveJourneyError || error instanceof JourneyInputError
        ? error.message
        : "The command failed; details are withheld.",
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  void runLiveCommand(process.argv[2], process.env).then((code) => {
    process.exitCode = code;
  });
