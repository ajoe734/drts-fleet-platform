import { createHash } from "node:crypto";

import { Inject, Injectable, Optional } from "@nestjs/common";

import type {
  PartnerEligibilityAdapterInput,
  PartnerEligibilityAdapterInterface,
  PartnerEligibilityAdapterResult,
} from "./partner-eligibility-adapter.interface";

export const REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE =
  "issuer_reference_lookup_v1";

type Env = Record<string, string | undefined>;
const REFERENCE_TOKEN_ELIGIBILITY_ENV = "REFERENCE_TOKEN_ELIGIBILITY_ENV";

/**
 * No live issuer is wired for this adapter (real issuer integration is
 * SR-LIVE-FINANCE-001, out of scope here); the reference-token convention
 * below is a demo convention, never a real eligibility check. Checked via
 * DRTS_ENV / APP_ENV only, mirroring `assertFakePaymentEnvironment` in
 * fake-payment-provider.ts: shared dev deliberately runs with
 * NODE_ENV=production, so NODE_ENV must not be treated as a strict signal
 * here or the demo path would wrongly fail closed in shared dev.
 */
function isIssuerEligibilityDemoStrictEnvironment(env: Env): boolean {
  return ["DRTS_ENV", "APP_ENV"].some((key) =>
    ["prod", "production", "stage", "staging"].includes(
      (env[key] ?? "").trim().toLowerCase(),
    ),
  );
}

@Injectable()
export class ReferenceTokenEligibilityAdapter implements PartnerEligibilityAdapterInterface {
  readonly adapterCode = REFERENCE_TOKEN_ELIGIBILITY_ADAPTER_CODE;
  readonly adapterVersion = "v1";

  constructor(
    @Optional()
    @Inject(REFERENCE_TOKEN_ELIGIBILITY_ENV)
    private readonly env: Env = process.env,
  ) {}

  supports(
    contract: PartnerEligibilityAdapterInput["contract"],
    entry: PartnerEligibilityAdapterInput["entry"],
  ) {
    void entry;
    return contract.adapterCode === this.adapterCode;
  }

  async verify(
    input: PartnerEligibilityAdapterInput,
  ): Promise<PartnerEligibilityAdapterResult> {
    const referenceTokenHash =
      input.command.referenceToken?.trim() &&
      input.command.referenceToken.trim()
        ? `sha256:${createHash("sha256")
            .update(input.command.referenceToken.trim())
            .digest("hex")}`
        : null;
    const hashSuffix = referenceTokenHash?.slice(-8) ?? "unknown";
    const cardProgramCode =
      input.entry.programCode ??
      input.entry.bankCode ??
      input.entry.partnerCode;
    const benefitReference =
      input.command.benefitReference?.trim() ||
      `benefit-${input.entry.partnerCode}-${hashSuffix}`;

    if (isIssuerEligibilityDemoStrictEnvironment(this.env)) {
      // Fail closed: no real issuer is wired, so staging/production must
      // route to manual review instead of defaulting unmarked tokens to
      // "eligible".
      return {
        verificationStatus: "manual_review",
        decisionSource: "manual_fallback",
        verificationReasonCode:
          "REFERENCE_ISSUER_INTEGRATION_NOT_CONFIGURED",
        cardProgramCode,
        benefitReference,
        issuerAuthorizationRef: null,
        referenceTokenHash,
        expiresInSeconds: null,
        upstreamHttpStatus: null,
      };
    }

    // Demo issuer-reference lookup: a real issuer returns per-reference decisions.
    // Until a live issuer is wired, derive the decision deterministically from a
    // reference-token convention so the non-eligible governance paths
    // (pending review / not found / expired / cancelled) are exercisable. Tokens
    // without a decision marker resolve to "eligible" (the default happy path).
    // Reason codes carry a DEMO_ prefix even though decisionSource stays the
    // contract-allowed "issuer_reference_lookup" value, so audit/ops can
    // distinguish this convention-derived decision from a genuine issuer response.
    const rawToken = input.command.referenceToken?.trim().toLowerCase() ?? "";
    const decision = rawToken.includes("-pending")
      ? { verificationStatus: "manual_review" as const, verificationReasonCode: "DEMO_REFERENCE_PENDING_REVIEW" }
      : rawToken.includes("-missing")
        ? { verificationStatus: "ineligible" as const, verificationReasonCode: "DEMO_REFERENCE_NOT_FOUND" }
        : rawToken.includes("-expired")
          ? { verificationStatus: "ineligible" as const, verificationReasonCode: "DEMO_REFERENCE_EXPIRED" }
          : rawToken.includes("-cancelled")
            ? { verificationStatus: "ineligible" as const, verificationReasonCode: "DEMO_REFERENCE_CANCELLED" }
            : { verificationStatus: "eligible" as const, verificationReasonCode: "DEMO_REFERENCE_ACCEPTED" };

    return {
      verificationStatus: decision.verificationStatus,
      decisionSource: "issuer_reference_lookup",
      verificationReasonCode: decision.verificationReasonCode,
      cardProgramCode,
      benefitReference,
      issuerAuthorizationRef: `issuer-ref-${hashSuffix}`,
      referenceTokenHash,
      expiresInSeconds: input.contract.decisionTtlSeconds,
      upstreamHttpStatus: 200,
    };
  }
}
