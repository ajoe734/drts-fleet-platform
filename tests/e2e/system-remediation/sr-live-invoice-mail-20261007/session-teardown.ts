/**
 * Always-run cleanup: restores the billing profile and the +approve account,
 * then revokes every session of this run. Each step is attempted even when an
 * earlier one failed, and any failure fails the whole run, because the live
 * mail acceptance refuses an account that was not restored.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { revokeSessionToken } from "../sr-live-mail-001/session-teardown";
import {
  ARTIFACTS_DIR,
  InvoiceFixtureError,
  SESSION_KEYS,
  fixtureErrorCode,
  privateStatePath,
  restoreBillingProfile,
  retry,
  type FixtureApi,
  type InvoiceMailEnv,
} from "./invoice-fixture";
import {
  hostedAssertions,
  maskInActionsLog,
  mintAdminSession,
  restoreApproveAccount,
  validateInvoiceMailInputs,
  type AssertionSource,
} from "./session-bootstrap";

export interface InvoiceTeardownDeps {
  mask: (value: string) => void;
  assertions: (
    config: ReturnType<typeof validateInvoiceMailInputs>,
  ) => AssertionSource;
  wait?: (ms: number) => Promise<void>;
}

/**
 * A step-up proof is only issued within 15 minutes of login, and the browser
 * run may take that long, so restoring always uses a new admin session.
 * Restoring is still due if another version was deployed meanwhile: the
 * version that answers now is recorded, and the gate rejects a different one.
 */
async function cleanupApi(
  env: InvoiceMailEnv,
  deps: InvoiceTeardownDeps,
  onSessionIssued: (token: string) => void,
): Promise<FixtureApi> {
  const config = validateInvoiceMailInputs(env);
  const health = await fetch(`${config.apiOrigin}/health`, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const candidateSha = health.headers.get("x-drts-candidate-sha") ?? "";
  if (!health.ok || !/^[0-9a-f]{40}$/.test(candidateSha))
    throw new InvoiceFixtureError("cleanup_api_unavailable");
  const token = await mintAdminSession(
    { ...config, candidateSha },
    deps.assertions(config),
    deps.mask,
    onSessionIssued,
  );
  return {
    apiOrigin: config.apiOrigin,
    candidateSha,
    tenantId: config.tenantId,
    token,
  };
}

export async function teardownInvoiceMail(
  env: InvoiceMailEnv,
  deps: InvoiceTeardownDeps,
): Promise<void> {
  const evidence = {
    runId: env.GITHUB_RUN_ID,
    candidateSha: env.DRTS_CANDIDATE_SHA,
    deployed_sha: null as string | null,
    success: false,
    failures: [] as { step: string; code: string }[],
    sessions: [] as { key: string; status: string }[],
    billing_profile: { status: "failed" } as
      | Awaited<ReturnType<typeof restoreBillingProfile>>
      | { status: "failed" },
    approve_account: { status: "failed" } as
      | Awaited<ReturnType<typeof restoreApproveAccount>>
      | { status: "failed" },
  };
  const attempt = async (step: string, action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      evidence.failures.push({ step, code: fixtureErrorCode(error) });
    }
  };
  const logout = async (key: string, token: string | undefined) => {
    if (!token) {
      evidence.sessions.push({ key, status: "not_issued" });
      return;
    }
    const entry = { key, status: "failed" };
    evidence.sessions.push(entry);
    await attempt(`logout:${key}`, async () => {
      const { apiOrigin } = validateInvoiceMailInputs(env);
      await revokeSessionToken(apiOrigin, token).catch(() => {
        throw new InvoiceFixtureError("session_not_revoked");
      });
      entry.status = "success";
    });
  };

  await logout(SESSION_KEYS.readOnly, env[SESSION_KEYS.readOnly]);

  const cleanupTokens: string[] = [];
  await attempt("restore", async () => {
    const billingPath = privateStatePath(env, "billing-profile");
    const approvePath = privateStatePath(env, "approve-account");
    if (![billingPath, approvePath].some((path) => existsSync(path))) {
      evidence.billing_profile = { status: "not_changed" };
      evidence.approve_account = { status: "not_changed" };
      return;
    }
    const api = await retry(
      () =>
        cleanupApi(env, deps, (token) => void cleanupTokens.push(token)).catch(
          () => {
            throw new InvoiceFixtureError("cleanup_session_unavailable");
          },
        ),
      deps.wait,
    );
    evidence.deployed_sha = api.candidateSha;
    await attempt("restore:billing_profile", async () => {
      evidence.billing_profile = await restoreBillingProfile(
        api,
        billingPath,
        deps.wait,
      );
    });
    await attempt("restore:approve_account", async () => {
      evidence.approve_account = await restoreApproveAccount(
        api,
        approvePath,
        env[SESSION_KEYS.readOnly],
        deps.wait,
      );
    });
  });

  await logout(SESSION_KEYS.secondTenant, env[SESSION_KEYS.secondTenant]);
  await logout(SESSION_KEYS.primary, env[SESSION_KEYS.primary]);
  for (const token of cleanupTokens) await logout("cleanup", token);

  evidence.success = evidence.failures.length === 0;
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  writeFileSync(
    join(ARTIFACTS_DIR, "evidence-teardown.json"),
    JSON.stringify(evidence, null, 2),
  );
  if (!evidence.success)
    throw new Error(
      `Invoice mail cleanup failed; ${evidence.failures.map(({ step, code }) => `${step}=${code}`).join("; ")}`,
    );
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
)
  teardownInvoiceMail(process.env, {
    mask: maskInActionsLog,
    assertions: (config) => hostedAssertions(process.env, config),
  }).then(
    () => console.log("Invoice mail cleanup: everything restored and revoked."),
    (error: unknown) => {
      // Built above from this directory's fixed steps and codes only.
      console.error(
        error instanceof Error &&
          error.message.startsWith("Invoice mail cleanup")
          ? error.message
          : "Invoice mail cleanup failed; details omitted.",
      );
      process.exitCode = 1;
    },
  );
