import { generateKeyPairSync } from "node:crypto";

import * as jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "../../src/common/api-envelope";
import { JwtAuthService } from "../../src/common/auth/jwt-auth.service";
import { GoogleWorkloadIdentityAdapter } from "../../src/modules/auth/google-workload-identity.adapter";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import type { BillingSettlementService } from "../../src/modules/billing-settlement/billing-settlement.service";
import type { ReferralStatementRecord } from "../../src/modules/billing-settlement/referral-statement.types";
import { IdentityRepository } from "../../src/modules/identity/identity.repository";
import type { OwnedMobilityService } from "../../src/modules/owned-mobility/owned-mobility.service";
import type {
  IdentityContext,
  RecordReferralEmbedConsentCommand,
} from "@drts/contracts";
import {
  TenantApiKeyAuthGuard,
  TenantPartnerController,
} from "../../src/modules/tenant-partner/tenant-partner.controller";
import { TenantPartnerService } from "../../src/modules/tenant-partner/tenant-partner.service";
import { PartnerUserIdentityLinkRepository } from "../../src/modules/tenant-partner/partner-user-identity-link.repository";
import { ReferralEmbedHandoffRepository } from "../../src/modules/tenant-partner/referral-embed-handoff.repository";

function createController(
  jwtAuthService = new JwtAuthService(),
  adapterOrOptions?:
    | GoogleWorkloadIdentityAdapter
    | { googleWorkloadIdentityAdapter?: GoogleWorkloadIdentityAdapter },
) {
  const googleWorkloadIdentityAdapter =
    adapterOrOptions && "verifyServicePrincipal" in adapterOrOptions
      ? adapterOrOptions
      : adapterOrOptions?.googleWorkloadIdentityAdapter;
  const tenantPartnerService = new TenantPartnerService(
    new AuditNotificationService(),
  );

  return {
    jwtAuthService,
    tenantPartnerService,
    controller: new TenantPartnerController(
      tenantPartnerService,
      {} as BillingSettlementService,
      {} as OwnedMobilityService,
      jwtAuthService,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      googleWorkloadIdentityAdapter,
    ),
  };
}

/** Stub satisfying only the single method verifyGoogleAssertionOrInternalKey calls. */
function stubGoogleWorkloadIdentityAdapter(
  verify: () => Promise<void>,
): GoogleWorkloadIdentityAdapter {
  return {
    verifyServicePrincipal: verify,
  } as unknown as GoogleWorkloadIdentityAdapter;
}

const REFERRAL_WIF_AUDIENCE = "https://drts-dev-api.example.run.app";
const REFERRAL_WIF_SERVICE_ACCOUNT_EMAIL =
  "drts-dev-runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com";
const REFERRAL_WIF_PRINCIPAL_ID = "dev-web-runtime";

const { publicKey: referralWifPublicKey, privateKey: referralWifPrivateKey } =
  generateKeyPairSync("rsa", { modulusLength: 2048 });
const referralWifJwk = referralWifPublicKey.export({ format: "jwk" }) as {
  kty: string;
  n: string;
  e: string;
};
const REFERRAL_WIF_KID = "referral-handoff-test-key";

function signReferralWifToken(overrides?: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: "https://accounts.google.com",
      sub: "referral-wif-subject",
      email: REFERRAL_WIF_SERVICE_ACCOUNT_EMAIL,
      email_verified: true,
      aud: REFERRAL_WIF_AUDIENCE,
      iat: now,
      exp: now + 300,
      ...overrides,
    },
    referralWifPrivateKey,
    { algorithm: "RS256", keyid: REFERRAL_WIF_KID },
  );
}

function mockReferralWifJwks() {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            keys: [
              {
                kty: referralWifJwk.kty,
                kid: REFERRAL_WIF_KID,
                n: referralWifJwk.n,
                e: referralWifJwk.e,
              },
            ],
          }),
          { status: 200 },
        ),
    ),
  );
}

function wifHeaders(token: string) {
  return { "x-drts-google-id-token": token };
}

function configureReferralWifRegistry(
  overrides?: Partial<{ routeScopes: string[] }>,
) {
  process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS = JSON.stringify([
    {
      serviceAccountEmail: REFERRAL_WIF_SERVICE_ACCOUNT_EMAIL,
      principalId: REFERRAL_WIF_PRINCIPAL_ID,
      allowedTokenAudiences: [REFERRAL_WIF_AUDIENCE],
      routeScopes: overrides?.routeScopes ?? ["* *"],
    },
  ]);
}

describe("tenant partner ingress handoff controller", () => {
  afterEach(() => {
    delete process.env.JWT_SECRET;
    delete process.env.JWT_ISSUER;
    delete process.env.JWT_AUDIENCE;
    delete process.env.DRTS_INTERNAL_KEY;
    delete process.env.DRTS_REFERRAL_EMBED_HANDOFF_KEY;
    delete process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT;
    delete process.env.PARTNER_INGRESS_KEY_YUHE_RESIDENCE;
    delete process.env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS;
    vi.unstubAllGlobals();
  });

  it("issues a short-lived passenger bearer session and reuses the binding on reopen", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller, jwtAuthService } = createController();

    const first = await controller.issuePartnerIngressHandoff(
      {
        entrySlug: "bank-demo-alpha-airport",
        apiKey: "pk_demo_alpha_airport_20260428",
        partnerUserRef: "partner-user-001",
      },
      undefined,
      "req-partner-handoff-001",
    );
    const second = await controller.issuePartnerIngressHandoff(
      {
        entrySlug: "bank-demo-alpha-airport",
        apiKey: "pk_demo_alpha_airport_20260428",
        partnerUserRef: "partner-user-001",
      },
      undefined,
      "req-partner-handoff-002",
    );

    expect(first.data).toMatchObject({
      tokenType: "Bearer",
      expiresIn: "15m",
      partnerEntrySlug: "bank-demo-alpha-airport",
      drtsPassengerId: expect.stringMatching(/^passenger_/),
      identity: {
        actorType: "referral_passenger",
        actorId: expect.any(String),
        authMode: "jwt_bearer",
        realm: "partner",
        tenantId: "tenant-demo-001",
        partnerId: "partner-bank-demo-001",
        partnerProgramId: "program-airport-alpha",
        partnerEntrySlug: "bank-demo-alpha-airport",
        drtsPassengerId: expect.any(String),
        scopes: [
          "partner:handoff",
          "partner:eligibility:read",
          "partner:eligibility:write",
          "partner:book",
        ],
      },
    });
    expect(second.data.drtsPassengerId).toBe(first.data.drtsPassengerId);

    const verifiedPayload = jwtAuthService.verify(first.data.accessToken);
    expect(verifiedPayload).toMatchObject({
      sub: first.data.drtsPassengerId,
      actorType: "referral_passenger",
      realm: "partner",
      tenantId: "tenant-demo-001",
      partnerId: "partner-bank-demo-001",
      partnerProgramId: "program-airport-alpha",
      partnerEntrySlug: "bank-demo-alpha-airport",
      drtsPassengerId: first.data.drtsPassengerId,
    });
  });

  it("rejects partner ingress handoff for an invalid api key", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller } = createController();

    await expect(() =>
      controller.issuePartnerIngressHandoff(
        {
          entrySlug: "bank-demo-alpha-airport",
          apiKey: "wrong-demo-key",
          partnerUserRef: "partner-user-001",
        },
        undefined,
        "req-partner-handoff-003",
      ),
    ).rejects.toThrowError(ApiRequestError);
  });

  it("rejects internal bootstrap via the legacy internal key now that INTERNAL_KEY_EXCP_002 is retired (SEC-INTERNAL-KEY-WIF-MIGRATION-20260930)", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.DRTS_INTERNAL_KEY = "internal-dev-key";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller } = createController();

    await expect(
      controller.issuePartnerIngressHandoff(
        {
          entrySlug: "bank-demo-alpha-airport",
          partnerUserRef: "partner-user-002",
        },
        {
          headers: {
            "x-drts-internal-key": "internal-dev-key",
          },
          method: "POST",
          originalUrl: "/api/partner/ingress/handoff",
        },
        "req-partner-handoff-004",
      ),
    ).rejects.toThrowError(ApiRequestError);
  });

  it("allows internal callers to resolve the credential server-side via a verified Google workload identity assertion", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.JWT_ISSUER = "drts-tests";
    process.env.JWT_AUDIENCE = "drts-api";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const adapter = stubGoogleWorkloadIdentityAdapter(async () => {});
    const { controller } = createController(new JwtAuthService(), adapter);

    const response = await controller.issuePartnerIngressHandoff(
      {
        entrySlug: "bank-demo-alpha-airport",
        partnerUserRef: "partner-user-002",
      },
      {
        headers: {
          "x-drts-google-id-token": "fake-but-verified-assertion",
        },
        method: "POST",
        originalUrl: "/api/partner/ingress/handoff",
      },
      "req-partner-handoff-004",
    );

    expect(response.data).toMatchObject({
      tokenType: "Bearer",
      partnerEntrySlug: "bank-demo-alpha-airport",
      identity: {
        actorType: "referral_passenger",
        partnerEntrySlug: "bank-demo-alpha-airport",
      },
    });
  });

  it("rejects internal bootstrap when the Google workload identity assertion fails verification, even with DRTS_INTERNAL_KEY configured", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.DRTS_INTERNAL_KEY = "internal-dev-key";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const adapter = stubGoogleWorkloadIdentityAdapter(async () => {
      const err = new ApiRequestError(
        403,
        "WORKLOAD_AUDIENCE_MISMATCH",
        "wrong audience",
      );
      throw err;
    });
    const { controller } = createController(new JwtAuthService(), adapter);

    await expect(
      controller.issuePartnerIngressHandoff(
        {
          entrySlug: "bank-demo-alpha-airport",
          partnerUserRef: "partner-user-002b",
        },
        {
          headers: {
            "x-drts-google-id-token": "forged-assertion",
            "x-drts-internal-key": "internal-dev-key",
          },
          method: "POST",
          originalUrl: "/api/partner/ingress/handoff",
        },
        "req-partner-handoff-004b",
      ),
    ).rejects.toThrowError(ApiRequestError);
  });

  it("rejects internal bootstrap when the internal key header is missing", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.DRTS_INTERNAL_KEY = "internal-dev-key";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller } = createController();

    try {
      await controller.issuePartnerIngressHandoff(
        {
          entrySlug: "bank-demo-alpha-airport",
          partnerUserRef: "partner-user-003",
        },
        {
          headers: {},
          method: "POST",
          originalUrl: "/api/partner/ingress/handoff",
        },
        "req-partner-handoff-005",
      );
      expect.fail("expected internal bootstrap without key to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiRequestError);
      expect((error as ApiRequestError).getStatus()).toBe(401);
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "INTERNAL_KEY_REQUIRED",
        },
      });
    }
  });

  it("rejects internal bootstrap when only a bearer token is present", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.DRTS_INTERNAL_KEY = "internal-dev-key";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller } = createController();

    try {
      await controller.issuePartnerIngressHandoff(
        {
          entrySlug: "bank-demo-alpha-airport",
          partnerUserRef: "partner-user-004",
        },
        {
          headers: {
            authorization: "Bearer forged-browser-token",
          },
          method: "POST",
          originalUrl: "/api/partner/ingress/handoff",
        },
        "req-partner-handoff-006",
      );
      expect.fail("expected bearer-only internal bootstrap to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiRequestError);
      expect((error as ApiRequestError).getStatus()).toBe(401);
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "INTERNAL_KEY_REQUIRED",
        },
      });
    }
  });

  it("fails closed when internal bootstrap is requested without DRTS_INTERNAL_KEY configured", async () => {
    process.env.JWT_SECRET = "test-secret";
    process.env.PARTNER_INGRESS_KEY_BANK_DEMO_ALPHA_AIRPORT =
      "pk_demo_alpha_airport_20260428";

    const { controller } = createController();

    try {
      await controller.issuePartnerIngressHandoff(
        {
          entrySlug: "bank-demo-alpha-airport",
          partnerUserRef: "partner-user-005",
        },
        {
          headers: {},
          method: "POST",
          originalUrl: "/api/partner/ingress/handoff",
        },
        "req-partner-handoff-007",
      );
      expect.fail("expected missing internal-key config to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiRequestError);
      expect((error as ApiRequestError).getStatus()).toBe(503);
      expect((error as ApiRequestError).getResponse()).toMatchObject({
        error: {
          code: "INTERNAL_KEY_NOT_CONFIGURED",
        },
      });
    }
  });

  describe("referral embed handoff: Google workload identity (INTERNAL_KEY_EXCP_001 retired)", () => {
    beforeEach(() => {
      mockReferralWifJwks();
    });

    it("hands off and consumes a referral embed artifact for a registered Google workload identity", async () => {
      process.env.JWT_SECRET = "test-secret";
      process.env.PARTNER_INGRESS_KEY_YUHE_RESIDENCE = "yuhe-partner-key";
      configureReferralWifRegistry();

      const { controller } = createController(undefined, {
        googleWorkloadIdentityAdapter: new GoogleWorkloadIdentityAdapter(
          new IdentityRepository(),
        ),
      });
      const command = {
        entrySlug: "yuhe-residence",
        entryHost: "app.fabrikam-living.example",
        partnerUserRef: "resident-001",
      };

      const issued = await controller.issueReferralEmbedHandoffArtifact(
        command,
        {
          headers: wifHeaders(signReferralWifToken()),
          method: "POST",
          originalUrl: "/api/partner/ingress/referral-embed-handoff",
        },
        "req-referral-handoff-wif-authorized",
      );

      const scopedRequest = {
        headers: wifHeaders(signReferralWifToken()),
        method: "POST",
        originalUrl: "/api/partner/ingress/referral-embed-handoff/consume",
      };
      const consumed = await controller.consumeReferralEmbedHandoffArtifact(
        {
          artifact: issued.data.artifact,
          entrySlug: command.entrySlug,
          entryHost: command.entryHost,
        },
        scopedRequest,
        "req-referral-handoff-wif-consume",
      );

      expect(consumed.data).toMatchObject({
        handoffId: issued.data.handoffId,
        partnerEntrySlug: command.entrySlug,
        entryHost: command.entryHost,
      });

      await expect(
        controller.consumeReferralEmbedHandoffArtifact(
          {
            artifact: issued.data.artifact,
            entrySlug: command.entrySlug,
            entryHost: command.entryHost,
          },
          {
            headers: wifHeaders(signReferralWifToken()),
            method: "POST",
            originalUrl: "/api/partner/ingress/referral-embed-handoff/consume",
          },
          "req-referral-handoff-wif-replay",
        ),
      ).rejects.toMatchObject({ code: "REFERRAL_HANDOFF_REPLAYED" });
    });

    it("rejects referral embed handoff issuance for an unregistered Google workload identity", async () => {
      process.env.JWT_SECRET = "test-secret";
      configureReferralWifRegistry();

      const { controller } = createController(undefined, {
        googleWorkloadIdentityAdapter: new GoogleWorkloadIdentityAdapter(
          new IdentityRepository(),
        ),
      });

      await expect(
        controller.issueReferralEmbedHandoffArtifact(
          {
            entrySlug: "yuhe-residence",
            entryHost: "app.fabrikam-living.example",
            partnerUserRef: "resident-002",
          },
          {
            headers: wifHeaders(
              signReferralWifToken({
                email: "someone-else@dev-project.iam.gserviceaccount.com",
              }),
            ),
            method: "POST",
            originalUrl: "/api/partner/ingress/referral-embed-handoff",
          },
          "req-referral-handoff-wif-unregistered",
        ),
      ).rejects.toMatchObject({ code: "WORKLOAD_PRINCIPAL_NOT_REGISTERED" });
    });

    it("rejects referral embed handoff issuance for a registered identity outside its route scope", async () => {
      process.env.JWT_SECRET = "test-secret";
      configureReferralWifRegistry({
        routeScopes: ["POST auth/token"],
      });

      const { controller } = createController(undefined, {
        googleWorkloadIdentityAdapter: new GoogleWorkloadIdentityAdapter(
          new IdentityRepository(),
        ),
      });

      await expect(
        controller.issueReferralEmbedHandoffArtifact(
          {
            entrySlug: "yuhe-residence",
            entryHost: "app.fabrikam-living.example",
            partnerUserRef: "resident-003",
          },
          {
            headers: wifHeaders(signReferralWifToken()),
            method: "POST",
            originalUrl: "/api/partner/ingress/referral-embed-handoff",
          },
          "req-referral-handoff-wif-out-of-scope",
        ),
      ).rejects.toMatchObject({ code: "WORKLOAD_ROUTE_SCOPE_DENIED" });
    });

    it("rejects referral embed handoff routes when no workload identity assertion and no legacy key are presented", async () => {
      process.env.JWT_SECRET = "test-secret";
      configureReferralWifRegistry();

      const { controller } = createController(undefined, {
        googleWorkloadIdentityAdapter: new GoogleWorkloadIdentityAdapter(
          new IdentityRepository(),
        ),
      });
      const command = {
        entrySlug: "yuhe-residence",
        entryHost: "app.fabrikam-living.example",
        partnerUserRef: "resident-004",
      };

      await expect(
        controller.issueReferralEmbedHandoffArtifact(
          command,
          {
            headers: {},
            method: "POST",
            originalUrl: "/api/partner/ingress/referral-embed-handoff",
          },
          "req-referral-handoff-no-assertion-issue",
        ),
      ).rejects.toMatchObject({ code: "WORKLOAD_ASSERTION_MISSING" });

      await expect(
        controller.recordReferralEmbedConsent(
          {
            handoffId: "handoff-irrelevant",
            entrySlug: command.entrySlug,
            entryHost: command.entryHost,
            currentDrtsPassengerId: "passenger-irrelevant",
            currentPartnerEntrySlug: command.entrySlug,
            consentBundle: {
              bundleVersion: "irrelevant",
              grantedScopes: [],
              grantedAt: new Date().toISOString(),
            },
          },
          {
            headers: {},
            method: "POST",
            originalUrl: "/api/partner/ingress/referral-embed-handoff/consent",
          },
          "req-referral-handoff-no-assertion-consent",
        ),
      ).rejects.toMatchObject({ code: "WORKLOAD_ASSERTION_MISSING" });

      // The legacy x-drts-referral-handoff-key header no longer authorises
      // any route: INTERNAL_KEY_EXCP_001 was removed from
      // INTERNAL_KEY_EXCEPTION_REGISTRY, so this credential has no effect.
      await expect(
        controller.issueReferralEmbedHandoffArtifact(
          command,
          {
            headers: { "x-drts-referral-handoff-key": "any-legacy-value" },
            method: "POST",
            originalUrl: "/api/partner/ingress/referral-embed-handoff",
          },
          "req-referral-handoff-legacy-key-ignored",
        ),
      ).rejects.toMatchObject({ code: "WORKLOAD_ASSERTION_MISSING" });
    });

    it("fails closed when Google workload identity verification is unavailable (adapter not wired)", async () => {
      process.env.JWT_SECRET = "test-secret";
      const { controller } = createController();

      await expect(
        controller.issueReferralEmbedHandoffArtifact(
          {
            entrySlug: "yuhe-residence",
            entryHost: "app.fabrikam-living.example",
            partnerUserRef: "resident-005",
          },
          {
            headers: wifHeaders(signReferralWifToken()),
            method: "POST",
            originalUrl: "/api/partner/ingress/referral-embed-handoff",
          },
          "req-referral-handoff-no-adapter",
        ),
      ).rejects.toMatchObject({
        code: "WORKLOAD_IDENTITY_GOOGLE_NOT_CONFIGURED",
      });
    });
  });

  // The real renderer subsets the CJK font before PDF.js can read the artifact.
  it("renders the authorised referral statement as a safe downloadable artifact", async () => {
    const statement: ReferralStatementRecord = {
      statementId: "referral-statement-demo-2026-06",
      partnerEntrySlug: "referral-demo-community",
      period: "2026-06",
      periodStart: "2026-06-01T00:00:00.000Z",
      periodEnd: "2026-06-30T23:59:59.999Z",
      channelKey: "partner_referral",
      direction: "drts_pays_partner",
      currency: "TWD",
      status: "due",
      lines: [
        {
          tripId: "=formula-not-executed",
          completedAt: "2026-06-15T10:00:00.000Z",
          partnerEntrySlug: "referral-demo-community",
          fare: { amountMinor: 150000, currency: "TWD" },
          rateType: "percent",
          rateValue: 15,
          shareAmount: { amountMinor: 22500, currency: "TWD" },
        },
      ],
      totals: {
        tripCount: 1,
        activeRiderCount: 1,
        gmv: { amountMinor: 150000, currency: "TWD" },
        shareTotal: { amountMinor: 22500, currency: "TWD" },
      },
      artifactRef: {
        artifactId: "referral-statement-demo-2026-06",
        kind: "referral_settlement_statement",
        manifestHash: "manifest-hash-001",
      },
      generatedAt: "2026-07-01T00:00:00.000Z",
    };
    const tenantPartnerService = {
      getPartnerReferralStatement: () => statement,
    } as unknown as TenantPartnerService;
    const controller = new TenantPartnerController(
      tenantPartnerService,
      {} as BillingSettlementService,
      {} as OwnedMobilityService,
      new JwtAuthService(),
      {} as never,
    );

    const artifact = await controller.getPartnerReferralStatementArtifact(
      null,
      statement.period,
      "req-referral-statement-artifact",
    );
    const chunks: Buffer[] = [];
    for await (const chunk of artifact.getStream()) {
      chunks.push(Buffer.from(chunk));
    }

    expect(Buffer.concat(chunks).toString("utf8")).toContain(
      "'=formula-not-executed",
    );

    const beforePdf = JSON.stringify(statement);
    const pdfFile = await controller.getPartnerReferralStatementArtifact(
      null,
      statement.period,
      "req-pdf",
      "pdf",
    );
    expect(pdfFile.getHeaders()).toMatchObject({
      type: "application/pdf",
      disposition: 'attachment; filename="referral-statement-demo-2026-06.pdf"',
    });
    const pdfChunks: Buffer[] = [];
    for await (const chunk of pdfFile.getStream())
      pdfChunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(pdfChunks);
    expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const documentTask = getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: false,
      disableFontFace: true,
    });
    try {
      const pdf = await documentTask.promise;
      const page = await pdf.getPage(1);
      const text = (await page.getTextContent()).items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ");
      expect(text).toContain("TWD 1500.00");
      expect(text).toContain("TWD 225.00");
      expect(text.replace(/\s/g, "")).toContain(
        statement.artifactRef.manifestHash,
      );
      expect(text.replace(/\s/g, "")).toContain(statement.lines[0]!.tripId);
    } finally {
      await documentTask.destroy();
    }
    expect(JSON.stringify(statement)).toBe(beforePdf);
    await expect(
      controller.getPartnerReferralStatementArtifact(
        null,
        statement.period,
        "req-invalid-format",
        "xlsx",
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    statement.lines = [];
    await expect(
      controller.getPartnerReferralStatementArtifact(
        null,
        statement.period,
        "req-empty",
        "pdf",
      ),
    ).rejects.toMatchObject({ code: "REFERRAL_STATEMENT_NOT_FOUND" });
  }, 20_000);

  it("checks the authenticated partner entry before rendering a referral PDF", async () => {
    const tenant = new TenantPartnerService(new AuditNotificationService());
    const billing = { getReferralStatement: vi.fn() };
    const controller = new TenantPartnerController(
      tenant,
      billing as unknown as BillingSettlementService,
      {} as OwnedMobilityService,
      new JwtAuthService(),
      {} as never,
    );
    const identity: IdentityContext = {
      actorType: "partner_api_key",
      actorId: "partner-referral-demo-001",
      realm: "partner",
      authMode: "bootstrap_headers",
      roleFamilies: ["partner"],
      roles: ["partner"],
      scopes: ["billing:read"],
      tenantId: "wrong-tenant",
      partnerId: "partner-referral-demo-001",
      partnerProgramId: "program-referral-community",
      partnerEntrySlug: "referral-demo-community",
      supportedExecutionModes: ["discussion_planning"],
    };
    await expect(
      controller.getPartnerReferralStatementArtifact(
        null,
        "2026-06",
        "req-no-identity",
        "pdf",
      ),
    ).rejects.toMatchObject({ code: "PARTNER_SCOPE_REQUIRED" });
    await expect(
      controller.getPartnerReferralStatementArtifact(
        identity,
        "2026-06",
        "req-foreign",
        "pdf",
      ),
    ).rejects.toMatchObject({ code: "PARTNER_SCOPE_MISMATCH" });
    expect(billing.getReferralStatement).not.toHaveBeenCalled();
  });

  it("rejects cross-tenant SLA update when identity tenant does not match x-tenant-id", async () => {
    const { controller } = createController();
    const identity: IdentityContext = {
      actorType: "tenant_admin",
      actorId: "admin-a",
      realm: "tenant",
      authMode: "jwt_bearer",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:sla:write"],
      tenantId: "tenant-a",
      supportedExecutionModes: ["supervisor_managed_execution"],
    };

    await expect(
      controller.updateSlaProfile(
        { waitThresholdMin: 15 },
        identity,
        "tenant-b",
        "admin-a",
        "req-cross-tenant-sla",
      ),
    ).rejects.toThrowError(
      expect.objectContaining({
        status: 403,
        code: "TENANT_SCOPE_MISMATCH",
      }),
    );
  });

  it("allows same-tenant SLA update with matching identity", async () => {
    const { controller } = createController();
    const identity: IdentityContext = {
      actorType: "tenant_admin",
      actorId: "admin-a",
      realm: "tenant",
      authMode: "jwt_bearer",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:sla:write"],
      tenantId: "tenant-a",
      supportedExecutionModes: ["supervisor_managed_execution"],
    };

    const response = await controller.updateSlaProfile(
      { waitThresholdMin: 15 },
      identity,
      "tenant-a",
      "admin-a",
      "req-same-tenant-sla",
    );

    expect(response.data).toMatchObject({
      resourceType: "tenant_sla",
      resourceId: "tenant-a",
      status: "completed",
    });
  });

  it("rejects SLA update with negative threshold minutes", async () => {
    const { controller } = createController();
    const identity: IdentityContext = {
      actorType: "tenant_admin",
      actorId: "admin-a",
      realm: "tenant",
      authMode: "jwt_bearer",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:sla:write"],
      tenantId: "tenant-a",
      supportedExecutionModes: ["supervisor_managed_execution"],
    };

    for (const field of [
      "waitThresholdMin",
      "arrivalThresholdMin",
      "completionThresholdMin",
    ] as const) {
      await expect(
        controller.updateSlaProfile(
          { [field]: -1 },
          identity,
          "tenant-a",
          "admin-a",
          "req-neg-sla",
        ),
      ).rejects.toThrowError(
        expect.objectContaining({
          status: 400,
          code: "INVALID_SLA_THRESHOLD",
        }),
      );
    }
  });
});

describe("tenant API key authoritative consumer and usage tracking", () => {
  it("authenticates and updates usage tracking on listApiKeys when API key header is provided", async () => {
    const { controller, tenantPartnerService } = createController();

    const issued = tenantPartnerService.issueApiKey("tenant-demo-001", {
      keyName: "Consumer key",
      scopes: ["tenant:read"],
    });

    expect(issued.apiKey.lastUsedAt).toBeNull();

    // Call listApiKeys passing the plaintext API key via x-api-key header
    const response = await controller.listApiKeys(
      "tenant-demo-001",
      "req-list-with-key-001",
      null,
      issued.plaintextKey,
    );

    expect(response.data.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          apiKeyId: issued.apiKey.apiKeyId,
          lastUsedAt: expect.any(String),
          lastUsedWorkload: "tenant_api_list",
        }),
      ]),
    );

    // Call listApiKeys with Authorization: Bearer tk_...
    const bearerResponse = await controller.listApiKeys(
      "tenant-demo-001",
      "req-list-bearer-001",
      null,
      undefined,
      undefined,
      `Bearer ${issued.plaintextKey}`,
    );
    expect(bearerResponse.data.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          apiKeyId: issued.apiKey.apiKeyId,
          lastUsedAt: expect.any(String),
          lastUsedWorkload: "tenant_api_list",
        }),
      ]),
    );
  });

  it("authenticates and exchanges credentials through dedicated controller endpoints", async () => {
    const { controller, tenantPartnerService } = createController();

    const issued = tenantPartnerService.issueApiKey("tenant-demo-001", {
      keyName: "Exchange key",
      scopes: ["tenant:read", "tenant:write"],
    });

    // POST tenant/api-keys/authenticate
    const authResult = await controller.authenticateApiKey(
      { apiKey: issued.plaintextKey, requiredScopes: ["tenant:read"] },
      undefined,
      undefined,
      undefined,
      "tenant-demo-001",
      "req-auth-endpoint-001",
    );
    expect(authResult.data).toMatchObject({
      authenticated: true,
      apiKey: expect.objectContaining({
        apiKeyId: issued.apiKey.apiKeyId,
        lastUsedAt: expect.any(String),
        lastUsedWorkload: "tenant_api_authenticate",
      }),
      identity: expect.objectContaining({
        actorType: "tenant_admin",
        actorId: issued.apiKey.apiKeyId,
        tenantId: "tenant-demo-001",
      }),
    });

    // POST tenant/api-keys/exchange
    const exchangeResult = await controller.exchangeApiKey(
      undefined,
      issued.plaintextKey,
      undefined,
      undefined,
      "tenant-demo-001",
      "req-exchange-endpoint-001",
    );
    expect(exchangeResult.data).toMatchObject({
      tokenType: "Bearer",
      apiKeyId: issued.apiKey.apiKeyId,
      tenantId: "tenant-demo-001",
      scopes: expect.arrayContaining(["tenant:read", "tenant:write"]),
      identity: expect.objectContaining({
        actorType: "tenant_admin",
        tenantId: "tenant-demo-001",
      }),
    });
  });

  it("enforces TenantApiKeyAuthGuard on incoming requests", async () => {
    const { tenantPartnerService } = createController();
    const guard = new TenantApiKeyAuthGuard(tenantPartnerService);

    const issued = tenantPartnerService.issueApiKey("tenant-demo-001", {
      keyName: "Guard test key",
      scopes: ["tenant:read"],
    });

    // Valid header via x-api-key
    const mockRequest1: any = {
      headers: {
        "x-api-key": issued.plaintextKey,
        "x-tenant-id": "tenant-demo-001",
        "x-request-id": "req-guard-001",
      },
    };
    const context1: any = {
      switchToHttp: () => ({
        getRequest: () => mockRequest1,
      }),
    };

    const allowed1 = await guard.canActivate(context1);
    expect(allowed1).toBe(true);
    expect(mockRequest1.identity).toMatchObject({
      actorType: "tenant_admin",
      actorId: issued.apiKey.apiKeyId,
      tenantId: "tenant-demo-001",
    });
    expect(mockRequest1.authenticatedApiKey.lastUsedWorkload).toBe(
      "tenant_api_guard",
    );

    // Valid header via Authorization: Bearer tk_...
    const mockRequest2: any = {
      headers: {
        authorization: `Bearer ${issued.plaintextKey}`,
        "x-tenant-id": "tenant-demo-001",
      },
    };
    const context2: any = {
      switchToHttp: () => ({
        getRequest: () => mockRequest2,
      }),
    };
    const allowed2 = await guard.canActivate(context2);
    expect(allowed2).toBe(true);

    // Missing key fails with 401
    const mockRequest3: any = {
      headers: {},
    };
    const context3: any = {
      switchToHttp: () => ({
        getRequest: () => mockRequest3,
      }),
    };
    await expect(guard.canActivate(context3)).rejects.toMatchObject({
      status: 401,
      response: {
        error: {
          code: "TENANT_API_KEY_REQUIRED",
        },
      },
    });
  });

  it("records referral embed consent successfully via Google workload identity", async () => {
    process.env.JWT_SECRET = "test-secret";
    mockReferralWifJwks();
    configureReferralWifRegistry();

    const handoffs = new ReferralEmbedHandoffRepository();
    const links = new PartnerUserIdentityLinkRepository();
    const tenantPartnerService = new TenantPartnerService(
      new AuditNotificationService(),
      undefined,
      undefined,
      undefined,
      undefined,
      links,
      handoffs,
    );
    const entry = tenantPartnerService.getPartnerEntry("yuhe-residence");
    const link = await links.resolveOrCreate({
      entrySlug: entry.entrySlug,
      partnerUserRef: "consent-wif-controller-unit",
    });
    const now = new Date().toISOString();
    const artifact = "consent-wif-controller-handoff";
    await handoffs.issue({
      artifact,
      entrySlug: entry.entrySlug,
      entryHost: entry.entryHost!,
      partnerUserRef: link.partnerUserRef,
      drtsPassengerId: link.drtsPassengerId,
      tenantId: entry.tenantId!,
      partnerId: entry.partnerId,
      partnerProgramId: entry.programId,
      consentRequired: true,
      consentBundleVersion: null,
      consentGrantedAt: null,
      issuedAt: now,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const pending =
      await tenantPartnerService.consumeReferralEmbedHandoffArtifact({
        artifact,
        entrySlug: entry.entrySlug,
        entryHost: entry.entryHost!,
      });
    expect(pending.identityActive).toBe(false);

    const identities = new IdentityRepository();
    await identities.onModuleInit();
    const jwtAuthService = new JwtAuthService(identities, tenantPartnerService);
    const controller = new TenantPartnerController(
      tenantPartnerService,
      {} as BillingSettlementService,
      {} as OwnedMobilityService,
      jwtAuthService,
      {} as never,
      identities,
      undefined,
      undefined,
      undefined,
      undefined,
      new GoogleWorkloadIdentityAdapter(identities),
    );
    const recordConsent = vi.spyOn(
      tenantPartnerService,
      "recordReferralEmbedConsent",
    );
    const command: RecordReferralEmbedConsentCommand = {
      handoffId: pending.handoffId,
      entrySlug: entry.entrySlug,
      entryHost: entry.entryHost!,
      currentDrtsPassengerId: link.drtsPassengerId,
      currentPartnerEntrySlug: entry.entrySlug,
      consentBundle: {
        bundleVersion: "v1",
        grantedScopes: ["trip.manage", "pii.trip", "identity.bind"],
        grantedAt: now,
        actorIp: "127.0.0.1",
        userAgent: "test-agent",
      },
    };

    const response = await controller.recordReferralEmbedConsent(
      command,
      {
        headers: wifHeaders(signReferralWifToken()),
        method: "POST",
        originalUrl: "/api/partner/ingress/referral-embed-handoff/consent",
      },
      "req-record-consent",
    );

    expect(response.data.handoffId).toBe(pending.handoffId);
    expect(recordConsent).toHaveBeenCalledWith(command);
    expect(response.data).toMatchObject({
      identityActive: true,
      identity: {
        tenantId: entry.tenantId,
        partnerId: entry.partnerId,
        partnerProgramId: entry.programId,
        partnerEntrySlug: entry.entrySlug,
        drtsPassengerId: link.drtsPassengerId,
        scopes: expect.arrayContaining(["partner:book"]),
      },
    });
    const issued = response.data;
    if (
      !("accessToken" in issued) ||
      typeof issued.accessToken !== "string" ||
      !("sessionId" in issued) ||
      typeof issued.sessionId !== "string"
    ) {
      throw new Error(
        "Confirmed consent must issue a canonical bearer session.",
      );
    }
    expect(jwtAuthService.verify(issued.accessToken)).toMatchObject({
      sid: issued.sessionId,
      actorType: "referral_passenger",
      realm: "partner",
      tenantId: entry.tenantId,
      partnerId: entry.partnerId,
      partnerProgramId: entry.programId,
      partnerEntrySlug: entry.entrySlug,
      drtsPassengerId: link.drtsPassengerId,
      scopes: expect.arrayContaining(["partner:book"]),
    });
    expect(await identities.getSession(issued.sessionId)).toMatchObject({
      principalId: link.drtsPassengerId,
      actorId: link.drtsPassengerId,
      realm: "partner",
      status: "active",
    });
  });

  it("rejects referral embed consent when no workload identity assertion is presented", async () => {
    process.env.JWT_SECRET = "test-secret";
    mockReferralWifJwks();
    configureReferralWifRegistry();

    const { controller } = createController(undefined, {
      googleWorkloadIdentityAdapter: new GoogleWorkloadIdentityAdapter(
        new IdentityRepository(),
      ),
    });
    const command = {
      handoffId: "handoff-123",
      entrySlug: "demo-slug",
      entryHost: "demo-host",
      consentBundle: {
        bundleVersion: "v1",
        grantedScopes: ["trip.manage", "pii.trip", "identity.bind"] as any,
        grantedAt: new Date().toISOString(),
      },
    };

    await expect(
      controller.recordReferralEmbedConsent(
        command,
        {
          headers: {}, // Missing assertion
          method: "POST",
          originalUrl: "/api/partner/ingress/referral-embed-handoff/consent",
        } as any,
        "req-record-consent-missing-key",
      ),
    ).rejects.toMatchObject({ code: "WORKLOAD_ASSERTION_MISSING" });

    await expect(
      controller.recordReferralEmbedConsent(
        command,
        {
          headers: wifHeaders(
            signReferralWifToken({
              email: "someone-else@dev-project.iam.gserviceaccount.com",
            }),
          ),
          method: "POST",
          originalUrl: "/api/partner/ingress/referral-embed-handoff/consent",
        } as any,
        "req-record-consent-invalid-key",
      ),
    ).rejects.toMatchObject({ code: "WORKLOAD_PRINCIPAL_NOT_REGISTERED" });
  });

  it("returns 404 MAIL_DELIVERY_NOT_FOUND for an unknown mail delivery id", async () => {
    const { controller } = createController();
    const identity: IdentityContext = {
      actorType: "tenant_admin",
      actorId: "admin-a",
      realm: "tenant",
      authMode: "jwt_bearer",
      roleFamilies: ["tenant"],
      roles: ["tenant_admin"],
      scopes: ["tenant:read"],
      tenantId: "tenant-a",
      supportedExecutionModes: ["supervisor_managed_execution"],
    };

    await expect(
      controller.getMailDelivery(
        "00000000-0000-0000-0000-000000000000",
        identity,
        "tenant-a",
        "req-mail-delivery-not-found",
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "MAIL_DELIVERY_NOT_FOUND",
    });
  });
});
