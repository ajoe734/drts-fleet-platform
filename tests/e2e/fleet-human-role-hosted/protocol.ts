/**
 * Pure, socket-free helpers for the Fleet human-role hosted job. Kept apart
 * from fleet-human-roles.ts so they can be unit tested without a network.
 */
import { fileURLToPath } from "node:url";

/**
 * Resolves a file next to the calling module. `tsx` launches this job's
 * entrypoint in CommonJS mode, where `import.meta.dirname` is undefined;
 * `import.meta.url` stays populated in that same mode, so anchor on it
 * instead (same pattern as sr-live-mail-001/mailbox-observer.ts).
 */
export function resolveSiblingScriptPath(moduleUrl: string, fileName: string): string {
  return fileURLToPath(new URL(fileName, moduleUrl));
}

export function syntheticRunId(candidateSha: string): string {
  const shortSha = candidateSha.slice(0, 12);
  const nonce = Math.random().toString(36).slice(2, 10);
  return `fhrh-${shortSha}-${nonce}`;
}

export function syntheticEntrySlug(runId: string, label: string): string {
  return `${runId}-${label}`;
}

/**
 * Meets PasswordPolicyService's single-factor minimum (SA/SD PWD-LOGIN-008):
 * long, mixed-case, digits and a symbol. Never logged or persisted by the
 * caller; only ever sent over HTTPS to accept-with-password/password-login.
 */
export function syntheticStaffPassword(): string {
  const alphabetUpper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const alphabetLower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*-_=+";
  const pick = (alphabet: string, count: number) =>
    Array.from(
      { length: count },
      () => alphabet[Math.floor(Math.random() * alphabet.length)],
    ).join("");
  const raw =
    pick(alphabetUpper, 6) + pick(alphabetLower, 8) + pick(digits, 4) + pick(symbols, 2);
  return raw
    .split("")
    .sort(() => Math.random() - 0.5)
    .join("");
}

export function maskLines(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((value) => value && value.trim()))].map(
    (value) => `::add-mask::${value.replace(/%/g, "%25")}`,
  );
}

/** Scans a JSON-serializable evidence object for leaked mail/credential shapes. */
export function assertNoLeakedSecretsInEvidence(
  evidence: unknown,
  forbidden: readonly string[],
): void {
  const serialized = JSON.stringify(evidence);
  for (const secret of forbidden) {
    if (secret && secret.trim() && serialized.includes(secret)) {
      throw new Error("Evidence file would leak a masked secret value");
    }
  }
  if (/@/.test(serialized.replace(/"@type"|"@context"/g, ""))) {
    throw new Error("Evidence file carries an '@' character; emails are not allowed");
  }
  if (/eyJ[A-Za-z0-9_-]{10,}/.test(serialized)) {
    throw new Error("Evidence file carries a JWT-shaped token");
  }
}

export interface InviteIssuedShape {
  invitationId: string;
  membershipId: string;
  principalId: string;
  roleCode: string;
  deliveryOutcome: "sent" | "unavailable" | "failed";
}

/** Validates the real inviteFleetStaff envelope shape against its contract. */
export function parseInviteIssuedResponse(body: unknown): InviteIssuedShape {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  const invitation = data?.invitation as Record<string, unknown> | undefined;
  const member = data?.member as Record<string, unknown> | undefined;
  if (
    !data ||
    !invitation ||
    typeof invitation.invitationId !== "string" ||
    !invitation.invitationId ||
    typeof invitation.roleCode !== "string" ||
    !member ||
    typeof member.membershipId !== "string" ||
    !member.membershipId ||
    typeof member.principalId !== "string" ||
    !member.principalId ||
    typeof data.deliveryOutcome !== "string" ||
    !["sent", "unavailable", "failed"].includes(data.deliveryOutcome)
  ) {
    throw new Error("Invitation issuance response does not match the contract shape");
  }
  return {
    invitationId: invitation.invitationId,
    membershipId: member.membershipId,
    principalId: member.principalId,
    roleCode: invitation.roleCode,
    deliveryOutcome: data.deliveryOutcome as InviteIssuedShape["deliveryOutcome"],
  };
}

export interface SessionIdentityShape {
  principalId: string;
  realm: string;
  actorType: string;
  partnerId?: string;
  partnerEntrySlug?: string;
}

export function parseSessionResponse(body: unknown): SessionIdentityShape {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  const identity = data?.identity as Record<string, unknown> | undefined;
  if (
    data?.active !== true ||
    !identity ||
    typeof identity.principalId !== "string" ||
    !identity.principalId ||
    typeof identity.realm !== "string" ||
    typeof identity.actorType !== "string"
  ) {
    throw new Error("Session response does not match the contract shape");
  }
  return {
    principalId: identity.principalId,
    realm: identity.realm,
    actorType: identity.actorType,
    ...(typeof identity.partnerId === "string"
      ? { partnerId: identity.partnerId }
      : {}),
    ...(typeof identity.partnerEntrySlug === "string"
      ? { partnerEntrySlug: identity.partnerEntrySlug }
      : {}),
  };
}

export function requireCandidateShaHeader(
  headerValue: string | null,
  expected: string,
): void {
  if (headerValue !== expected) {
    throw new Error(
      "Deployed candidate SHA changed mid-run; aborting rather than trusting stale evidence",
    );
  }
}
