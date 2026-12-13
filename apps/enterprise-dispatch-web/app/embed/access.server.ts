import { createHash } from "node:crypto";
import { cookies } from "next/headers";
import {
  ENTERPRISE_TENANT_SESSION_COOKIE,
  verifyEnterpriseTenantSession,
  type EnterpriseTenantSession,
} from "@/lib/enterprise-session.server";
import type { EnterpriseEmbedStateKind } from "@/lib/enterprise-route-config";
import { readEnterpriseAppHandoff } from "./handoff.server";

export type EmbedDenial =
  | Exclude<EnterpriseEmbedStateKind, "handoff-ok">
  | "degraded";

export function embedFailure(error: unknown) {
  const status = (error as { statusCode?: number } | null)?.statusCode;
  if (status === 401) return "reauth-required";
  if (status === 403) return "unsupported-host";
  return "degraded";
}

export type EmbedAccess =
  | { kind: EmbedDenial }
  | {
      kind: "handoff-ok";
      session: EnterpriseTenantSession;
      host: string;
      binding: string;
      canBook: boolean;
    };

// Every page and mutation resolves a fresh session. A valid S1 login alone
// neither identifies the host App nor establishes the user's consent.
export async function getEmbedAccess(): Promise<EmbedAccess> {
  const token = (await cookies()).get(ENTERPRISE_TENANT_SESSION_COOKIE)?.value;
  if (!token) return { kind: "fallback-to-web" };
  const { session, status } = await verifyEnterpriseTenantSession(token);
  if (!session) {
    return {
      kind:
        status === 401
          ? "reauth-required"
          : status === 403
            ? "unsupported-host"
            : "degraded",
    };
  }
  if (session.expiresAt && !(Date.parse(session.expiresAt) > Date.now())) {
    return { kind: "reauth-required" };
  }
  const handoff = await readEnterpriseAppHandoff(session);
  if (!handoff) return { kind: "fallback-to-web" };
  if (
    handoff.hostVerified !== true ||
    !handoff.host?.trim() ||
    session.authMode !== "jwt_bearer" ||
    !session.subject ||
    session.actorId !== session.subject ||
    !session.sessionId ||
    !session.scopes?.includes("tenant:read") ||
    handoff.tenantId !== session.tenantId ||
    handoff.subject !== session.subject ||
    handoff.sessionId !== session.sessionId
  ) {
    return { kind: "unsupported-host" };
  }
  if (!session.expiresAt || !(Date.parse(handoff.expiresAt) > Date.now())) {
    return { kind: "reauth-required" };
  }
  if (handoff.consent !== "granted" && handoff.consent !== "not_required") {
    return { kind: "consent-required" };
  }
  // Opaque UI reset key only. It grants no access and exposes no session ID.
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        session.sessionId,
        session.tenantId,
        session.subject,
        handoff.host,
      ]),
    )
    .digest("hex");
  return {
    kind: "handoff-ok",
    session,
    host: handoff.host,
    binding,
    canBook: session.scopes.includes("tenant:write"),
  };
}
