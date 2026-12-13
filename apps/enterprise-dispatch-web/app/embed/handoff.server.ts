import type { EnterpriseTenantSession } from "@/lib/enterprise-session.server";

// Internal result required from an enterprise App authority. Never deserialize
// this from a URL, header, client action argument or the website cookie.
export interface EnterpriseAppHandoff {
  host: string;
  tenantId: string;
  subject: string;
  sessionId: string;
  expiresAt: string;
  consent: "granted" | "not_required" | "required";
}

export async function readEnterpriseAppHandoff(
  _session: EnterpriseTenantSession,
): Promise<EnterpriseAppHandoff | null> {
  // The configured tenant OIDC exchange establishes membership only.
  // auth/session supplies no verified App origin, consumed handoff or consent.
  // Referral/partner grants have a different audience. Keep S2 closed until
  // an authority can attest these facts for this exact tenant OIDC session.
  return null;
}
