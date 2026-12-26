/**
 * Runs the tenant console cases of tenant_viewer with a login made for this run
 * only. It is the program that second-tenant-session.ts is asked to `run`:
 *
 *   second-tenant-session.ts run -- node --import tsx session-bootstrap.ts
 *
 * That command invites and signs in the member, hands the login over in one
 * environment variable, and revokes it and suspends the member however this
 * program ends. Here the login is checked against the frozen release and passed
 * on to Playwright, again only in the environment of that one process.
 */
import { strict as assert, AssertionError } from "node:assert";
import { spawn } from "node:child_process";
import {
  CONTROLLED_VIEWER,
  getIdentityField,
  isolatedHeaders,
  validateControlledViewerSession,
  verifyIdentityReadback,
  type ControlledViewerSession,
} from "./guards";
import type { Deployment, Inventory, Plan } from "./model";
import {
  output,
  readJson,
  selectionFile,
  writeJson,
  type CaseSelection,
} from "./runner";

/** The longest time second-tenant-session.ts lets a command run. */
const LONGEST_RUN_MS = 40 * 60_000;

type Env = Readonly<Record<string, string | undefined>>;

function tokenClaims(token: string): unknown {
  assert(
    /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token),
    "lent login is not a session token",
  );
  try {
    return JSON.parse(
      Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"),
    );
  } catch {
    assert.fail("lent login has no readable claims");
  }
}

/** Refuses the login unless token and server agree on who it belongs to. */
export async function openControlledViewer(input: {
  token: string;
  invokerToken: string | undefined;
  approvalRef: string;
  deployment: Deployment;
  inventory: Inventory;
  fetch?: typeof fetch;
  now?: number;
}): Promise<ControlledViewerSession> {
  const { deployment, inventory } = input;
  const { app, role, tenantId, origin, cookie } = CONTROLLED_VIEWER;
  const claims = tokenClaims(input.token);
  const subject = getIdentityField(claims, "sub");
  const expires = getIdentityField(claims, "exp");
  assert(
    typeof subject === "string" && subject.trim(),
    "lent login names no subject",
  );
  assert(
    typeof expires === "number" &&
      expires * 1000 > (input.now ?? Date.now()) + LONGEST_RUN_MS,
    "lent login expires before the cases can end",
  );
  const session: ControlledViewerSession = {
    app,
    role,
    kind: "authorized-isolation",
    // The reviewed plan is what allows these cases; nothing else is claimed.
    authorizationRef: input.approvalRef,
    subjectAlias: "dedicated-test-tenant-viewer",
    sandboxOnly: true,
    identity: {
      path: "/api/auth/session",
      subjectPath: "data.identity.actor_id",
      rolePath: "data.identity.roles",
      classification: "direct",
      expectedSubject: subject,
      expectedTenantId: tenantId,
    },
    storageState: {
      cookies: [
        {
          name: cookie,
          value: input.token,
          domain: new URL(origin).hostname,
          path: "/",
          expires,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ],
      origins: [],
    },
  };
  // Before the first request: the cookie may only go to the frozen origin.
  validateControlledViewerSession(session, deployment, inventory);

  const response = await (input.fetch ?? fetch)(
    new URL(session.identity.path, origin),
    {
      headers: {
        ...isolatedHeaders(origin, origin, input.invokerToken, {}),
        cookie: `${cookie}=${input.token}`,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    },
  );
  verifyIdentityReadback(session, await response.json().catch(() => null), {
    expectedRole: role,
    status: response.status,
    candidateSha: response.headers.get("x-drts-candidate-sha") ?? undefined,
    expectedRuntimeSha: inventory.runtimeSha,
  });
  return session;
}

/** Inherits the output, which second-tenant-session.ts prints redacted. */
const runPlaywright = (env: NodeJS.ProcessEnv): Promise<number> =>
  new Promise((resolve, reject) => {
    spawn(
      "pnpm",
      [
        "exec",
        "playwright",
        "test",
        "-c",
        "playwright.live-global-ux.config.ts",
      ],
      { env, stdio: "inherit" },
    )
      .on("error", reject)
      .on("exit", (code) => resolve(code ?? 1));
  });

/** Returns the exit code of the browser run. */
export async function runControlledCases(
  env: Env,
  replace: { fetch?: typeof fetch; runBrowser?: typeof runPlaywright } = {},
): Promise<number> {
  const { [CONTROLLED_VIEWER.lentVariable]: token, ...rest } = env;
  assert(
    env.GITHUB_ACTIONS === "true" &&
      env.GLOBAL_UX_HOSTED === "authorized-shared-dev",
    "hosted execution only",
  );
  assert(token, "no login was lent to this command");
  const inventory = readJson<Inventory>(`${output}/inventory.json`);
  const deployment = readJson<Deployment>(`${output}/deployment-before.json`);
  const { controlled } = readJson<CaseSelection>(selectionFile);
  assert(controlled.length > 0, "no case needs the lent login");
  const session = await openControlledViewer({
    token,
    invokerToken: readJson<Record<string, string>>(env.GLOBAL_UX_TOKENS!)[
      CONTROLLED_VIEWER.origin
    ],
    approvalRef: readJson<Plan>(env.GLOBAL_UX_PLAN!).approvalRef,
    deployment,
    inventory,
    ...(replace.fetch ? { fetch: replace.fetch } : {}),
  });
  writeJson(`${output}/controlled-session.json`, {
    status: "identity-verified",
    app: session.app,
    role: session.role,
    tenantId: session.identity.expectedTenantId,
    subject: session.identity.expectedSubject,
    origin: CONTROLLED_VIEWER.origin,
    runtimeSha: inventory.runtimeSha,
    authorizationRef: session.authorizationRef,
    sessionExpiresAt: new Date(
      session.storageState.cookies[0]!.expires * 1000,
    ).toISOString(),
    cases: controlled.length,
  });
  return (replace.runBrowser ?? runPlaywright)({
    ...rest,
    GLOBAL_UX_CASE_SET: "controlled",
    GLOBAL_UX_CONTROLLED_SESSION: JSON.stringify(session),
  } as NodeJS.ProcessEnv);
}

// Import-safe for repository unit checks.
if (process.argv[1]?.endsWith("/session-bootstrap.ts"))
  void runControlledCases(process.env).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      // Only this directory's own fixed sentences; other errors may quote input.
      const reason =
        error instanceof AssertionError && error.generatedMessage === false
          ? error.message.split("\n")[0]
          : "Required input or identity readback unavailable; details suppressed.";
      writeJson(`${output}/failure-controlled-session.json`, {
        status: "blocked",
        phase: "controlled-session",
        reason,
      });
      console.error(`Controlled tenant_viewer cases not run: ${reason}`);
      process.exitCode = 1;
    },
  );
