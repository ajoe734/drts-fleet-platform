import { Inject, Injectable, Optional } from "@nestjs/common";

import type {
  PartnerEligibilityAdapterInput,
  PartnerEligibilityAdapterInterface,
  PartnerEligibilityAdapterResult,
} from "./partner-eligibility-adapter.interface";

export const BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE =
  "issuer_bank_card_inline_v1";

type Env = Record<string, string | undefined>;
const BANK_CARD_INLINE_ELIGIBILITY_ENV = "BANK_CARD_INLINE_ELIGIBILITY_ENV";

/**
 * No live issuer is wired for this adapter (real issuer integration is
 * SR-LIVE-FINANCE-001, out of scope here); the card-last-digit rule below is
 * a demo convention, never a real eligibility check. Checked via DRTS_ENV /
 * APP_ENV only, mirroring `assertFakePaymentEnvironment` in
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
export class BankCardInlineEligibilityAdapter implements PartnerEligibilityAdapterInterface {
  readonly adapterCode = BANK_CARD_INLINE_ELIGIBILITY_ADAPTER_CODE;
  readonly adapterVersion = "v1";

  constructor(
    @Optional()
    @Inject(BANK_CARD_INLINE_ELIGIBILITY_ENV)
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
    const cardLast4 = input.command.cardLast4?.trim() ?? "";
    const cardProgramCode =
      input.entry.programCode ??
      input.entry.bankCode ??
      input.entry.partnerCode;
    const benefitReference =
      input.command.benefitReference?.trim() ||
      `benefit-${input.entry.partnerCode}-${cardLast4}`;

    if (isIssuerEligibilityDemoStrictEnvironment(this.env)) {
      // Fail closed: no real issuer is wired, so staging/production must
      // route to manual review instead of guessing from the card digits.
      return {
        verificationStatus: "manual_review",
        decisionSource: "manual_fallback",
        verificationReasonCode: "BANK_CARD_ISSUER_INTEGRATION_NOT_CONFIGURED",
        cardProgramCode,
        benefitReference,
        issuerAuthorizationRef: null,
        referenceTokenHash: null,
        expiresInSeconds: null,
        upstreamHttpStatus: null,
      };
    }

    // Demo decision: no real issuer is wired (see SR-LIVE-FINANCE-001), so the
    // reason code carries a DEMO_ prefix even though decisionSource stays the
    // contract-allowed "issuer_realtime" value, letting audit/ops distinguish
    // this convention-derived decision from a genuine issuer response.
    const lastDigit = Number(cardLast4.at(-1) ?? "");
    const eligible = Number.isFinite(lastDigit) && lastDigit % 2 === 0;

    return {
      verificationStatus: eligible ? "eligible" : "ineligible",
      decisionSource: "issuer_realtime",
      verificationReasonCode: eligible
        ? "DEMO_CARD_PROGRAM_MATCHED"
        : "DEMO_CARD_PROGRAM_NOT_ELIGIBLE",
      cardProgramCode,
      benefitReference,
      issuerAuthorizationRef: `issuer-auth-${input.entry.partnerCode}-${cardLast4}`,
      referenceTokenHash: null,
      expiresInSeconds: input.contract.decisionTtlSeconds,
      upstreamHttpStatus: 200,
    };
  }
}
