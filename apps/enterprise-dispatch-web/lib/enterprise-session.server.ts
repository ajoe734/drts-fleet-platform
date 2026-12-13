import type {
  TenantBillingProfile,
  TenantDashboardSummary,
  TenantQuotaSummary,
  TenantUserRoleRecord,
} from "@drts/contracts";
import {
  createEnterpriseDispatchSessionClient,
  type EnterpriseDispatchTenantClient,
  type EnterpriseShellQuotaContext,
  type EnterpriseShellSessionContext,
} from "./api-client";

// Uses the existing tenant-console session cookie and authoritative auth/session API.
// Access tokens stay in server code; client components receive only verified tenantId
// and sanitized display context.
export const ENTERPRISE_TENANT_SESSION_COOKIE = "drts_tenant_session";

export type {
  EnterpriseShellQuotaContext,
  EnterpriseShellSessionContext,
};

export interface EnterpriseTenantSession {
  accessToken: string;
  tenantId: string;
  actorId?: string;
  principalId?: string;
  subject?: string;
  sessionId?: string;
  authMode?: string;
  expiresAt?: string;
  roles?: string[];
  scopes?: string[];
  displayName?: string;
  email?: string;
  tenantName?: string;
  upstreamHeaders?: Record<string, string>;
}

function readNonEmptyString(
  source: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): string | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export async function verifyEnterpriseTenantSession(
  accessToken: string | undefined,
  apiBaseUrl = process.env.DRTS_API_URL?.trim() || "http://localhost:3001",
): Promise<{ session: EnterpriseTenantSession | null; status: number }> {
  const trimmedToken = accessToken?.trim();
  if (!trimmedToken) return { session: null, status: 401 };
  try {
    const target = new URL("/api/auth/session", apiBaseUrl);
    const headers = new Headers({ Authorization: `Bearer ${trimmedToken}` });
    const audience =
      process.env.DRTS_API_AUTH_AUDIENCE?.trim() ||
      (target.hostname.endsWith(".a.run.app") ? target.origin : null);
    let upstreamHeaders: Record<string, string> | undefined;
    if (audience) {
      const metadata = new URL(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity",
      );
      metadata.searchParams.set("audience", audience);
      metadata.searchParams.set("format", "full");
      const tokenResponse = await fetch(metadata, {
        headers: { "Metadata-Flavor": "Google" },
        cache: "no-store",
      });
      if (!tokenResponse.ok) return { session: null, status: 503 };
      const identityToken = (await tokenResponse.text()).trim();
      if (!identityToken) return { session: null, status: 503 };
      const serverlessAuthHeader = `Bearer ${identityToken}`;
      upstreamHeaders = {
        "x-serverless-authorization": serverlessAuthHeader,
        "x-drts-google-id-token": identityToken,
      };
      // Cloud Run's own IAM invoker check (network hop).
      headers.set("x-serverless-authorization", serverlessAuthHeader);
      // apps/api's app-level caller identity, verified against Google's
      // public JWKS (INTERNAL_KEY_EXCP_002 retired, SEC-INTERNAL-KEY-WIF-MIGRATION-20260930).
      headers.set("x-drts-google-id-token", identityToken);
    }
    const response = await fetch(target, {
      headers,
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      return {
        session: null,
        status:
          response.status >= 500 ? 503 : response.status === 403 ? 403 : 401,
      };
    }
    const body = await response.json();
    const payload = body?.data ?? body;
    const identity =
      payload?.identity && typeof payload.identity === "object"
        ? (payload.identity as Record<string, unknown>)
        : undefined;
    const tenantId = readNonEmptyString(identity, ["tenant_id", "tenantId"]);
    const rawScopes = readStringArray(identity?.scopes);
    if (
      payload?.active !== true ||
      identity?.realm !== "tenant" ||
      !tenantId ||
      (rawScopes !== undefined && !rawScopes.includes("tenant:read"))
    ) {
      return { session: null, status: 403 };
    }
    const actorId = readNonEmptyString(identity, ["actor_id", "actorId"]);
    const principalId = readNonEmptyString(identity, [
      "principal_id",
      "principalId",
    ]);
    const subject = readNonEmptyString(identity, ["subject", "sub"]);
    const sessionId = readNonEmptyString(identity, ["sessionId", "session_id"]);
    const authMode = readNonEmptyString(identity, ["authMode", "auth_mode"]);
    const expiresAt = readNonEmptyString(identity, ["expiresAt", "expires_at"]);
    const roles = readStringArray(identity?.roles);
    const displayName = readNonEmptyString(identity, [
      "display_name",
      "displayName",
      "name",
    ]);
    const email = readNonEmptyString(identity, ["email"]);
    const tenantName = readNonEmptyString(identity, [
      "tenant_name",
      "tenantName",
    ]);
    return {
      session: {
        accessToken: trimmedToken,
        tenantId,
        ...(actorId ? { actorId } : {}),
        ...(principalId ? { principalId } : {}),
        ...(subject ? { subject } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(authMode ? { authMode } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(roles ? { roles } : {}),
        ...(rawScopes ? { scopes: rawScopes } : {}),
        ...(displayName ? { displayName } : {}),
        ...(email ? { email } : {}),
        ...(tenantName ? { tenantName } : {}),
        ...(upstreamHeaders ? { upstreamHeaders } : {}),
      },
      status: 200,
    };
  } catch {
    return { session: null, status: 503 };
  }
}

export function matchSessionTenantUser(
  session: EnterpriseTenantSession,
  users: readonly TenantUserRoleRecord[],
): TenantUserRoleRecord | null {
  const exactCandidates = new Set(
    [session.actorId, session.principalId, session.subject]
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value)),
  );
  const emailCandidates = new Set(
    [session.email, session.actorId, session.subject]
      .map((value) => value?.trim().toLowerCase())
      .filter((value): value is string => Boolean(value && value.includes("@"))),
  );

  for (const user of users) {
    if (user.tenantId !== session.tenantId) {
      continue;
    }
    const userIds = [user.userId, user.subjectId, user.subject]
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value));
    if (userIds.some((candidate) => exactCandidates.has(candidate))) {
      return user;
    }
    const normalizedEmail = user.email?.trim().toLowerCase();
    if (normalizedEmail && emailCandidates.has(normalizedEmail)) {
      return user;
    }
  }
  return null;
}

function buildQuotaContext(
  quotaSummary: TenantQuotaSummary | null,
  dashboardSummary: TenantDashboardSummary | null,
  hadError: boolean,
): EnterpriseShellQuotaContext {
  const warningCount = dashboardSummary
    ? dashboardSummary.costCenterWarnings.length
    : null;

  if (quotaSummary) {
    const usedRides =
      (quotaSummary.usage?.confirmedBookingCount ?? 0) +
      (quotaSummary.usage?.pendingReservedBookingCount ?? 0);
    const limitRides =
      typeof quotaSummary.limit?.bookingCountLimit === "number"
        ? quotaSummary.limit.bookingCountLimit
        : null;
    return {
      status: "ready",
      usedRides,
      limitRides,
      periodKey: quotaSummary.periodKey ?? dashboardSummary?.periodMonth ?? null,
      enforcementMode: quotaSummary.limit?.enforcementMode ?? null,
      costCenterWarningCount: warningCount,
      source: "tenant_quota",
    };
  }

  if (dashboardSummary) {
    return {
      status: "ready",
      usedRides: dashboardSummary.bookingCount,
      limitRides: null,
      periodKey: dashboardSummary.periodMonth ?? null,
      enforcementMode: null,
      costCenterWarningCount: warningCount,
      source: "dashboard_summary",
    };
  }

  return {
    status: hadError ? "error" : "unavailable",
    usedRides: null,
    limitRides: null,
    periodKey: null,
    enforcementMode: null,
    costCenterWarningCount: null,
    source: "none",
  };
}

export async function resolveEnterpriseSessionContext(
  session: EnterpriseTenantSession,
  client: Pick<
    EnterpriseDispatchTenantClient,
    "getQuotaSummary" | "getDashboardSummary" | "listUsers" | "getBillingProfile"
  >,
  options?: {
    dashboardSummary?: TenantDashboardSummary | null;
  },
): Promise<EnterpriseShellSessionContext> {
  const canReadBilling =
    !session.scopes || session.scopes.includes("tenant:billing:read");

  const [usersResult, quotaResult, dashboardResult, billingResult] =
    await Promise.allSettled([
      client.listUsers(),
      client.getQuotaSummary(),
      options?.dashboardSummary !== undefined
        ? Promise.resolve(options.dashboardSummary)
        : client.getDashboardSummary(),
      canReadBilling ? client.getBillingProfile() : Promise.resolve(null),
    ]);

  const users =
    usersResult.status === "fulfilled" && Array.isArray(usersResult.value)
      ? usersResult.value
      : [];
  const matchedUser = matchSessionTenantUser(session, users);

  const quotaSummary =
    quotaResult.status === "fulfilled" ? quotaResult.value : null;
  const dashboardSummary =
    dashboardResult.status === "fulfilled" ? dashboardResult.value : null;
  const billingProfile: TenantBillingProfile | null =
    billingResult.status === "fulfilled" ? billingResult.value : null;

  const tenantName =
    session.tenantName?.trim() ||
    billingProfile?.invoiceTitle?.trim() ||
    null;

  const userName =
    matchedUser?.displayName?.trim() ||
    session.displayName?.trim() ||
    matchedUser?.email?.trim() ||
    session.email?.trim() ||
    session.actorId?.trim() ||
    session.principalId?.trim() ||
    session.subject?.trim() ||
    null;

  const userRole =
    matchedUser?.roleCode?.trim() || session.roles?.[0]?.trim() || null;

  const userEmail =
    matchedUser?.email?.trim() || session.email?.trim() || null;

  const supportEmail = billingProfile?.email?.trim() || null;

  const quotaHadError =
    quotaResult.status === "rejected" || dashboardResult.status === "rejected";

  return {
    status: "authenticated",
    tenantId: session.tenantId,
    tenantName,
    userName,
    userRole,
    userEmail,
    actorId: session.actorId ?? session.principalId ?? session.subject ?? null,
    supportEmail,
    quota: buildQuotaContext(quotaSummary, dashboardSummary, quotaHadError),
  };
}

export async function loadEnterpriseShellSessionContext(
  accessToken: string | undefined,
  apiBaseUrl = process.env.DRTS_API_URL?.trim() || "http://localhost:3001",
): Promise<EnterpriseShellSessionContext> {
  const verified = await verifyEnterpriseTenantSession(accessToken, apiBaseUrl);
  if (!verified.session) {
    const isUpstreamError = verified.status >= 500;
    return {
      status: isUpstreamError ? "error" : "unauthenticated",
      tenantId: null,
      tenantName: null,
      userName: null,
      userRole: null,
      userEmail: null,
      actorId: null,
      supportEmail: null,
      quota: {
        status: isUpstreamError ? "error" : "unavailable",
        usedRides: null,
        limitRides: null,
        periodKey: null,
        enforcementMode: null,
        costCenterWarningCount: null,
        source: "none",
      },
    };
  }

  const client = createEnterpriseDispatchSessionClient(
    verified.session,
    apiBaseUrl,
  );
  return resolveEnterpriseSessionContext(verified.session, client);
}
