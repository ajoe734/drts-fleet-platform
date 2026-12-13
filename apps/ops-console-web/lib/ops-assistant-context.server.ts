/**
 * Ops Assistant — server-side envelope seeds (design handoff §5).
 *
 * Resolves the identity slice and health snapshot on the server so the
 * `OpsAssistantContextProvider` starts with honest SSR state (no hydration
 * drift, never falsely claiming `healthy` before an actual API check).
 */

import type { IdentityContext, UiHealthEnvelope } from "@drts/contracts";
import { resolveRuntimeHealth } from "@drts/ui-web";
import { getServerOpsClient } from "./api-client.server";
import type { OpsAssistantIdentity } from "../components/ops-assistant/context-envelope";

export const UNVERIFIED_HEALTH_IMPACT = "health_not_yet_checked";

export type OpsHealthProbePayload = {
  service?: unknown;
  status?: unknown;
  mode?: unknown;
  execution_mode?: unknown;
  timestamp?: unknown;
  lastCheckedAt?: unknown;
};

function resolveEnv(): string {
  return (
    process.env.DRTS_ENV ||
    process.env.NEXT_PUBLIC_DRTS_ENV ||
    process.env.NODE_ENV ||
    "development"
  );
}

function normalizeServerTimestamp(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return "";
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? value : "";
}

/**
 * Bootstrap identity matching the ops-console client bootstrap (`api-client.ts`
 * uses actorType `ops_user`, realm `ops`). Used when the identity read is
 * unavailable so the envelope is always populated.
 */
function bootstrapIdentity(): OpsAssistantIdentity {
  return {
    actorType: "ops_user",
    realm: "ops",
    env: resolveEnv(),
  };
}

/**
 * Resolve the §5 identity slice from the live identity context, falling back to
 * the bootstrap identity on any failure.
 */
export async function resolveOpsAssistantIdentity(): Promise<OpsAssistantIdentity> {
  const env = resolveEnv();
  try {
    const client = await getServerOpsClient();
    const identity = (await client.getIdentityContext()) as IdentityContext;
    return {
      actorType: identity.actorType,
      realm: identity.realm,
      ...(identity.tenantId ? { tenant: identity.tenantId } : {}),
      env,
    };
  } catch {
    return bootstrapIdentity();
  }
}

/**
 * Map an actual API `/health` payload into a `UiHealthEnvelope`.
 * Never fabricates `healthy` or a synthetic check timestamp when no verified
 * API health response has been received.
 */
export function buildOpsAssistantHealthEnvelope(
  payload?: OpsHealthProbePayload | null,
  options?: { responseOk?: boolean },
): UiHealthEnvelope {
  if (!payload && options?.responseOk === undefined) {
    return {
      status: "degraded",
      degradedServices: [
        {
          service: "api",
          impact: UNVERIFIED_HEALTH_IMPACT,
          severity: "warning",
        },
      ],
      lastCheckedAt: "",
    };
  }

  const resolved = resolveRuntimeHealth({
    status: payload?.status,
    ...(options?.responseOk !== undefined
      ? { responseOk: options.responseOk }
      : {}),
  });
  const serviceName =
    typeof payload?.service === "string" && payload.service.trim().length > 0
      ? payload.service.trim()
      : "api";
  const lastCheckedAt = normalizeServerTimestamp(
    payload?.timestamp ?? payload?.lastCheckedAt,
  );
  const modeDetail =
    typeof payload?.mode === "string" && payload.mode.trim().length > 0
      ? payload.mode.trim()
      : typeof payload?.execution_mode === "string" &&
          payload.execution_mode.trim().length > 0
        ? payload.execution_mode.trim()
        : undefined;

  if (resolved === "healthy") {
    return {
      status: "healthy",
      degradedServices: [],
      lastCheckedAt,
    };
  }

  if (resolved === "down") {
    return {
      status: "down",
      degradedServices: [
        {
          service: serviceName,
          impact: modeDetail ?? "api_health_down",
          severity: "critical",
        },
      ],
      lastCheckedAt,
    };
  }

  return {
    status: "degraded",
    degradedServices: [
      {
        service: serviceName,
        impact: modeDetail ?? `api_health_${resolved}`,
        severity: "warning",
      },
    ],
    lastCheckedAt,
  };
}

/**
 * Seed health for the envelope.
 *
 * When invoked synchronously without an API payload (e.g. initial SSR seed in
 * `app/layout.tsx` prior to client live probing), this returns an explicit
 * unverified snapshot instead of fabricating `healthy` or a fake timestamp.
 * When passed an actual API `/health` payload, it maps the real status.
 */
export function seedOpsAssistantHealth(
  payload?: OpsHealthProbePayload | null,
  options?: { responseOk?: boolean },
): UiHealthEnvelope {
  return buildOpsAssistantHealthEnvelope(payload, options);
}

/**
 * Fetch the live API health endpoint on the server and map it into a
 * `UiHealthEnvelope` without fabricating healthy state on failure.
 */
export async function resolveOpsAssistantHealth(): Promise<UiHealthEnvelope> {
  const apiBaseUrl =
    process.env.DRTS_API_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    "http://localhost:3001";
  try {
    const response = await fetch(new URL("/health", apiBaseUrl), {
      cache: "no-store",
    });
    const body = (await response
      .json()
      .catch(() => null)) as OpsHealthProbePayload | null;
    return buildOpsAssistantHealthEnvelope(body, { responseOk: response.ok });
  } catch {
    return buildOpsAssistantHealthEnvelope(null, { responseOk: false });
  }
}
