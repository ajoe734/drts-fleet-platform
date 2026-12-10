import { describe, expect, it } from "vitest";

import type {
  PartnerChannelEntryRecord,
  PartnerEligibilityIntegrationContractRecord,
} from "@drts/contracts";

import { BankCardInlineEligibilityAdapter } from "../../src/modules/tenant-partner/bank-card-inline-eligibility.adapter";
import { ReferenceTokenEligibilityAdapter } from "../../src/modules/tenant-partner/reference-token-eligibility.adapter";
import type { PartnerEligibilityAdapterInput } from "../../src/modules/tenant-partner/partner-eligibility-adapter.interface";

/**
 * ISSUER-ELIGIBILITY-DEMO-FAILCLOSED-20261209: neither adapter has a real
 * issuer behind it (real issuer integration is SR-LIVE-FINANCE-001, out of
 * scope). Before this fix both adapters derived "eligible" from a card-digit
 * / token-naming convention with decisionSource "issuer_realtime" /
 * "issuer_reference_lookup" in every environment, including staging and
 * production, which would have let a benefit through on a guess. These
 * tests call the real adapters directly (no mocked verify()); strict
 * environments must fail closed to manual_review, while dev/demo keeps the
 * exact previous behavior other unit tests already depend on.
 */

function buildEntry(
  overrides: Partial<PartnerChannelEntryRecord> = {},
): PartnerChannelEntryRecord {
  return {
    partnerId: "partner-bank-001",
    partnerCode: "BANK_DEMO",
    partnerType: "bank_partner",
    programId: "program-airport-001",
    programCode: "AIRPORT",
    tenantId: "tenant-demo-001",
    bankCode: "812",
    entrySlug: "bank-demo-fixture",
    displayName: "Bank Demo Fixture",
    businessDispatchSubtype: "credit_card_airport_transfer",
    authMode: "partner_api_key",
    eligibilityMode: "bank_card_inline",
    entryHost: null,
    entryPath: null,
    themeAccent: null,
    brandingMetadata: null,
    eligibilityContract: null,
    status: "active",
    activeFlag: true,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    auditMetadata: {
      source: "test_fixture",
      requestId: null,
      createdBy: null,
      updatedBy: null,
    },
    ...overrides,
  };
}

function buildContract(
  overrides: Partial<PartnerEligibilityIntegrationContractRecord> = {},
): PartnerEligibilityIntegrationContractRecord {
  return {
    contractId: "contract-fixture-001",
    adapterCode: "issuer_bank_card_inline_v1",
    adapterKind: "issuer_bank_card_inline",
    adapterVersion: "v1",
    eligibilityMode: "bank_card_inline",
    decisionTtlSeconds: 3600,
    retryPolicy: null,
    manualFallbackPolicy: null,
    sensitiveDataPolicy: null,
    notes: [],
    ...overrides,
  };
}

function buildInput(
  command: PartnerEligibilityAdapterInput["command"],
  entryOverrides: Partial<PartnerChannelEntryRecord> = {},
  contractOverrides: Partial<PartnerEligibilityIntegrationContractRecord> = {},
): PartnerEligibilityAdapterInput {
  return {
    entry: buildEntry(entryOverrides),
    contract: buildContract(contractOverrides),
    command,
  };
}

describe("BankCardInlineEligibilityAdapter strict-mode fail-closed", () => {
  it("never auto-approves on staging even for a card digit that would be eligible in demo mode", async () => {
    const adapter = new BankCardInlineEligibilityAdapter({
      DRTS_ENV: "staging",
    });

    const result = await adapter.verify(
      buildInput({ entrySlug: "bank-demo-fixture", cardLast4: "2468" }),
    );

    expect(result.verificationStatus).toBe("manual_review");
    expect(result.decisionSource).toBe("manual_fallback");
    expect(result.verificationReasonCode).toBe(
      "BANK_CARD_ISSUER_INTEGRATION_NOT_CONFIGURED",
    );
    expect(result.decisionSource).not.toBe("issuer_realtime");
  });

  it("fails closed when APP_ENV (not DRTS_ENV) marks a production-like environment", async () => {
    const adapter = new BankCardInlineEligibilityAdapter({
      APP_ENV: "production",
    });

    const result = await adapter.verify(
      buildInput({ entrySlug: "bank-demo-fixture", cardLast4: "2468" }),
    );

    expect(result.verificationStatus).toBe("manual_review");
    expect(result.decisionSource).toBe("manual_fallback");
  });

  it("keeps the exact existing demo heuristic in development", async () => {
    const adapter = new BankCardInlineEligibilityAdapter({
      DRTS_ENV: "development",
    });

    const eligible = await adapter.verify(
      buildInput({ entrySlug: "bank-demo-fixture", cardLast4: "2468" }),
    );
    expect(eligible).toMatchObject({
      verificationStatus: "eligible",
      decisionSource: "issuer_realtime",
      verificationReasonCode: "DEMO_CARD_PROGRAM_MATCHED",
    });

    const ineligible = await adapter.verify(
      buildInput({ entrySlug: "bank-demo-fixture", cardLast4: "1357" }),
    );
    expect(ineligible).toMatchObject({
      verificationStatus: "ineligible",
      decisionSource: "issuer_realtime",
      verificationReasonCode: "DEMO_CARD_PROGRAM_NOT_ELIGIBLE",
    });
  });

  it("marks the dev demo reason code as distinguishable from a real issuer decision", async () => {
    // decisionSource stays the contract-allowed "issuer_realtime" value (no
    // "demo" variant exists in PARTNER_ELIGIBILITY_DECISION_SOURCES), so the
    // DEMO_ reason-code prefix is what lets audit/ops tell this
    // convention-derived decision apart from a genuine issuer response.
    const adapter = new BankCardInlineEligibilityAdapter({
      DRTS_ENV: "development",
    });

    const result = await adapter.verify(
      buildInput({ entrySlug: "bank-demo-fixture", cardLast4: "2468" }),
    );

    expect(result.verificationReasonCode).toMatch(/^DEMO_/);
  });

  it("stays in demo mode for shared dev, where NODE_ENV=production but DRTS_ENV=development", async () => {
    // Matches .github/workflows/deploy-dev.yml Cloud Run env (NODE_ENV=production,
    // DRTS_ENV=development): NODE_ENV must never be read as a strict signal here.
    const adapter = new BankCardInlineEligibilityAdapter({
      NODE_ENV: "production",
      DRTS_ENV: "development",
    });

    const result = await adapter.verify(
      buildInput({ entrySlug: "bank-demo-fixture", cardLast4: "2468" }),
    );

    expect(result.verificationStatus).toBe("eligible");
    expect(result.decisionSource).toBe("issuer_realtime");
  });
});

describe("ReferenceTokenEligibilityAdapter strict-mode fail-closed", () => {
  it("never defaults an unmarked token to eligible on staging", async () => {
    const adapter = new ReferenceTokenEligibilityAdapter({
      DRTS_ENV: "staging",
    });

    const result = await adapter.verify(
      buildInput(
        {
          entrySlug: "bank-demo-fixture",
          referenceToken: "raw-secret-token-no-marker",
        },
        {},
        { adapterCode: "issuer_reference_lookup_v1" },
      ),
    );

    expect(result.verificationStatus).toBe("manual_review");
    expect(result.decisionSource).toBe("manual_fallback");
    expect(result.verificationReasonCode).toBe(
      "REFERENCE_ISSUER_INTEGRATION_NOT_CONFIGURED",
    );
    expect(result.decisionSource).not.toBe("issuer_reference_lookup");
  });

  it("fails closed on production even for an explicit -pending/-missing marker", async () => {
    const adapter = new ReferenceTokenEligibilityAdapter({
      DRTS_ENV: "production",
    });

    const result = await adapter.verify(
      buildInput({
        entrySlug: "bank-demo-fixture",
        referenceToken: "token-missing",
      }),
    );

    expect(result.verificationStatus).toBe("manual_review");
    expect(result.decisionSource).toBe("manual_fallback");
  });

  it("keeps the exact existing demo convention in dev/test, including the default-eligible path", async () => {
    const adapter = new ReferenceTokenEligibilityAdapter({
      DRTS_ENV: "test",
    });

    const accepted = await adapter.verify(
      buildInput({
        entrySlug: "bank-demo-fixture",
        referenceToken: "raw-secret-token-987654",
      }),
    );
    expect(accepted).toMatchObject({
      verificationStatus: "eligible",
      decisionSource: "issuer_reference_lookup",
      verificationReasonCode: "DEMO_REFERENCE_ACCEPTED",
    });

    const pending = await adapter.verify(
      buildInput({
        entrySlug: "bank-demo-fixture",
        referenceToken: "token-pending",
      }),
    );
    expect(pending).toMatchObject({
      verificationStatus: "manual_review",
      verificationReasonCode: "DEMO_REFERENCE_PENDING_REVIEW",
    });
  });

  it("marks the dev demo reason code as distinguishable from a real issuer decision", async () => {
    // decisionSource stays the contract-allowed "issuer_reference_lookup"
    // value (no "demo" variant exists in PARTNER_ELIGIBILITY_DECISION_SOURCES),
    // so the DEMO_ reason-code prefix is what lets audit/ops tell this
    // convention-derived decision apart from a genuine issuer response.
    const adapter = new ReferenceTokenEligibilityAdapter({
      DRTS_ENV: "development",
    });

    const result = await adapter.verify(
      buildInput({
        entrySlug: "bank-demo-fixture",
        referenceToken: "raw-secret-token-987654",
      }),
    );

    expect(result.verificationReasonCode).toMatch(/^DEMO_/);
  });

  it("stays in demo mode for shared dev, where NODE_ENV=production but DRTS_ENV=development", async () => {
    const adapter = new ReferenceTokenEligibilityAdapter({
      NODE_ENV: "production",
      DRTS_ENV: "development",
    });

    const result = await adapter.verify(
      buildInput({
        entrySlug: "bank-demo-fixture",
        referenceToken: "raw-secret-token-987654",
      }),
    );

    expect(result.verificationStatus).toBe("eligible");
    expect(result.decisionSource).toBe("issuer_reference_lookup");
  });
});
